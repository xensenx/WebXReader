import { useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { loadPrivateCatalog, type PrivateCatalog } from '../../features/private-mode/private-library';
import { readPrivateOrganization, type PrivateOrganization } from '../../features/private-mode/private-library-operations';
import type { VaultSession } from '../../core/private-storage/vault-session';
import { Button } from '../common/Button';
import { PrivateModeLogo } from './PrivateCredentialForms';
import styles from './PrivateMode.module.css';
import privateModeTheme from './PrivateModeTheme.module.css';

const PLAYBACK_MS = 3_000;
const IMPACT_MS = 1_540;
const IMAGE_START_TIMEOUT_MS = 5_000;
const ANIMATION_URL = `${import.meta.env.BASE_URL}webxreader-lock-animation.svg`;

export function PrivateEntryTransition({ session, onReady, onFailure, onCancel }: {
  session: VaultSession;
  onReady: (session: VaultSession, catalog: PrivateCatalog, organization: PrivateOrganization) => void;
  onFailure: (session: VaultSession) => void;
  onCancel: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const imageEvents = useRef<{ loaded(): void; failed(): void } | null>(null);
  const [image, setImage] = useState<string | null>();
  const [impact, setImpact] = useState(false);
  const ready = useEffectEvent(onReady);
  const failed = useEffectEvent(onFailure);

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    // Focus the status content on entry; Tab reaches Cancel with its normal focus ring.
    status.current?.focus({ preventScroll: true });
    return () => element.close();
  }, []);

  useLayoutEffect(() => {
    const lifetime = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, session.signal]);
    const asset = new AbortController();
    const assetSignal = AbortSignal.any([signal, asset.signal]);
    const preference = window.matchMedia('(prefers-reduced-motion: reduce)');
    let objectUrl: string | undefined;
    let startTimeout: number | undefined;
    let impactTimeout: number | undefined;
    let playbackTimeout: number | undefined;
    let finishPresentation!: () => void;
    const presented = new Promise<void>((resolve) => { finishPresentation = resolve; });

    function releaseImage() {
      if (!objectUrl) return;
      URL.revokeObjectURL(objectUrl);
      objectUrl = undefined;
    }

    function stopMedia() {
      asset.abort();
      window.clearTimeout(startTimeout);
      window.clearTimeout(playbackTimeout);
      window.clearTimeout(impactTimeout);
      imageEvents.current = null;
      releaseImage();
      finishPresentation();
    }

    function showStill() {
      if (signal.aborted) return;
      stopMedia();
      setImage(null);
      setImpact(true);
    }

    function reportFailure() {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      failed(session);
    }

    function onPreferenceChange(event: MediaQueryListEvent) {
      if (event.matches) showStill();
    }

    signal.addEventListener('abort', reportFailure, { once: true });
    preference.addEventListener('change', onPreferenceChange);
    if (preference.matches) {
      showStill();
    } else {
      imageEvents.current = {
        loaded() {
          if (signal.aborted || playbackTimeout !== undefined) return;
          window.clearTimeout(startTimeout);
          impactTimeout = window.setTimeout(() => { if (!signal.aborted) setImpact(true); }, IMPACT_MS);
          playbackTimeout = window.setTimeout(finishPresentation, PLAYBACK_MS);
        },
        failed: showStill,
      };
      startTimeout = window.setTimeout(showStill, IMAGE_START_TIMEOUT_MS);
      void fetch(ANIMATION_URL, { mode: 'same-origin', signal: assetSignal }).then(async (response) => {
        if (!response.ok) throw new Error('Could not load the Private Mode animation.');
        const svg = await response.blob();
        assetSignal.throwIfAborted();
        // A fresh URL gives the approved SVG an independent timeline on every entry.
        objectUrl = URL.createObjectURL(svg.slice(0, svg.size, 'image/svg+xml'));
        setImage(objectUrl);
      }).catch(() => {
        if (!assetSignal.aborted) showStill();
      });
    }

    const initialize = session.checkAccess(signal).then(() => Promise.all([loadPrivateCatalog(session, signal), readPrivateOrganization(session, signal)]));
    void Promise.all([initialize, presented]).then(async ([[catalog, organization]]) => {
      signal.throwIfAborted();
      // Fence the handoff against credential changes during the presentation.
      await session.checkAccess(signal);
      signal.throwIfAborted();
      ready(session, catalog, organization);
    }).catch(reportFailure);

    return () => {
      lifetime.abort();
      signal.removeEventListener('abort', reportFailure);
      preference.removeEventListener('change', onPreferenceChange);
      stopMedia();
    };
  }, [session]);

  return (
    <dialog ref={dialog} className={`${styles.entryTransition} ${privateModeTheme.transition}`} aria-label="Opening Private Mode"
      data-impact={impact || undefined} data-still={image === null || undefined}
      onCancel={(event) => { event.preventDefault(); onCancel(); }}>
      <div className={styles.entryGroup}>
        <div className={styles.entryMark}>
          {image === null && <PrivateModeLogo className={styles.entryImage} />}
          {image && <img className={styles.entryImage} alt="" src={image} width="1320" height="1380"
            onLoad={() => imageEvents.current?.loaded()} onError={() => imageEvents.current?.failed()} />}
        </div>
        <p ref={status} tabIndex={-1} role="status">Decrypting your files...</p>
        <Button className={styles.entryCancel} type="button" variant="ghost" onClick={onCancel}>Cancel</Button>
      </div>
    </dialog>
  );
}
