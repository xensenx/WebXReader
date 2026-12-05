import { documentFragmentId, documentLink } from './url-policy';

export function sanitizeReaderLink(anchor: Element): void {
  const link = documentLink(anchor.getAttribute('href') ?? anchor.getAttribute('xlink:href') ?? '');
  for (const attr of ['target', 'rel', 'xlink:href', 'ping', 'download', 'referrerpolicy', 'attributionsrc']) {
    anchor.removeAttribute(attr);
  }
  if (!link) {
    anchor.removeAttribute('href');
    return;
  }
  anchor.setAttribute('href', link.href);
  if (link.kind === 'external') {
    anchor.setAttribute('target', '_blank');
    anchor.setAttribute('rel', 'noopener noreferrer');
  }
}

export function findReaderFragment(container: ParentNode, hash: string): Element | undefined {
  const id = documentFragmentId(hash);
  if (!id) return undefined;
  return Array.from(container.querySelectorAll('[id]')).find((element) => element.id === id);
}

type ReaderLinkEvent = {
  target: EventTarget | null;
  button: number;
  preventDefault: () => void;
};

/** Allow normal browser activation for external and mail links. Route publication links locally. */
export function handleReaderLink(event: ReaderLinkEvent, navigate?: (href: string) => void): boolean {
  if (!(event.target instanceof Element)) return false;
  const anchor = event.target.closest('a');
  if (!anchor) return false;
  const link = documentLink(anchor.getAttribute('href') ?? '');
  if (!link || link.kind === 'internal') {
    event.preventDefault();
    if (link && event.button === 0) navigate?.(link.href);
  }
  return true;
}
