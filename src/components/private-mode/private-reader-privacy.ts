import { documentLink } from '../../core/security/url-policy';

export function blockPrivateExternalLink(event: Event) {
  const target = event.target as Element | null;
  const anchor = target?.closest?.('a[href]');
  if (anchor && documentLink(anchor.getAttribute('href') ?? '')?.kind !== 'internal') {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
}

function blockDisclosure(event: Event) { event.preventDefault(); }

export function guardPrivateReader(root: HTMLElement, onKeyDown: (event: KeyboardEvent) => void) {
  const blocked = ['copy', 'cut', 'dragstart', 'contextmenu'] as const;
  function bind(target: Window | HTMLElement) {
    for (const name of blocked) target.addEventListener(name, blockDisclosure, true);
    target.addEventListener('click', blockPrivateExternalLink, true);
    target.addEventListener('auxclick', blockPrivateExternalLink, true);
    return () => {
      for (const name of blocked) target.removeEventListener(name, blockDisclosure, true);
      target.removeEventListener('click', blockPrivateExternalLink, true);
      target.removeEventListener('auxclick', blockPrivateExternalLink, true);
    };
  }
  const unbind = bind(root.ownerDocument.defaultView ?? root);
  const frames = new Map<HTMLIFrameElement, () => void>();
  function observeFrames() {
    for (const [frame, remove] of frames) if (!root.contains(frame)) { remove(); frames.delete(frame); }
    for (const frame of root.querySelectorAll('iframe')) {
      if (frames.has(frame)) continue;
      let unbindFrame: (() => void) | undefined;
      function attach() {
        unbindFrame?.();
        try {
          const win = frame.contentWindow;
          if (!win || !frame.contentDocument) return;
          const remove = bind(win);
          win.addEventListener('keydown', onKeyDown, true);
          unbindFrame = () => { remove(); win.removeEventListener('keydown', onKeyDown, true); };
        } catch { /* The existing EPUB sandbox remains in force. */ }
      }
      frame.addEventListener('load', attach);
      attach();
      frames.set(frame, () => { frame.removeEventListener('load', attach); unbindFrame?.(); });
    }
  }
  observeFrames();
  const observer = new MutationObserver(observeFrames);
  observer.observe(root, { childList: true, subtree: true });
  return () => { observer.disconnect(); frames.forEach((remove) => remove()); frames.clear(); unbind(); };
}
