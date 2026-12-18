import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';
import { matchPath, useBlocker, useNavigate, type BlockerFunction } from 'react-router-dom';
import { PRIVACY_PATH, TERMS_PATH, WELCOME_PATH } from '../../app/legal';
import { isShelfId } from '../../features/library/shelf-path';
import { Modal } from '../common/Modal';
import { Button } from '../common/Button';
import confirmStyles from '../common/ConfirmDialog.module.css';
import theme from './PrivateModeTheme.module.css';
import styles from './PrivateMode.module.css';

function ordinaryDestination(pathname: string) {
  const shelf = matchPath('/shelves/:shelfId', pathname);
  return shelf ? isShelfId(shelf.params.shelfId) : [
    '/', '/settings', '/series', '/series/:seriesId', '/stats', '/about', '/read/:bookId',
    PRIVACY_PATH, TERMS_PATH, WELCOME_PATH,
  ].some((path) => !!matchPath(path, pathname));
}

export function PrivateExitPrompt({ canBlock, onExit, surface }: {
  canBlock: () => boolean;
  onExit: (lock: boolean) => void;
  surface: RefObject<HTMLDivElement | null>;
}) {
  const first = useRef<Parameters<BlockerFunction>[0] | undefined>(undefined);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const navigate = useNavigate();
  const blocker = useBlocker(useCallback<BlockerFunction>((attempt) => {
    if (!canBlock() || !ordinaryDestination(attempt.nextLocation.pathname)) return false;
    first.current ??= attempt;
    return true;
  }, [canBlock]));
  const blocked = blocker.state === 'blocked';
  useLayoutEffect(() => {
    const node = surface.current;
    if (!blocked || !node) return;
    node.setAttribute('inert', '');
    return () => { node.removeAttribute('inert'); };
  }, [blocked, surface]);

  function cancel() {
    first.current = undefined;
    if (blocker.state === 'blocked') blocker.reset();
  }

  function exit(lock: boolean) {
    if (blocker.state !== 'blocked') return;
    const original = first.current;
    first.current = undefined;
    onExit(lock);
    if (!original || original.nextLocation.key === blocker.location.key) blocker.proceed();
    else {
      // A second history action must not replace the destination first presented for confirmation.
      blocker.reset();
      const { pathname, search, hash, state } = original.nextLocation;
      void navigate({ pathname, search, hash }, { state, replace: original.historyAction === 'REPLACE' });
    }
  }

  return <Modal isOpen={blocked} onClose={cancel} title="Do you want to exit and lock Private Mode?"
    size="sm" className={`${theme.theme} ${theme.exitConfirmation}`} initialFocusRef={cancelButton}>
    <div className={confirmStyles.container}>
      <p className={confirmStyles.message}>You can lock Private Mode now or leave it temporarily unlocked.</p>
      <div className={`${confirmStyles.actions} ${styles.exitActions}`}>
        <Button ref={cancelButton} onClick={cancel}>Cancel</Button>
        <Button onClick={() => exit(false)}>Exit</Button>
        <Button variant="primary" onClick={() => exit(true)}>Lock and exit</Button>
      </div>
    </div>
  </Modal>;
}
