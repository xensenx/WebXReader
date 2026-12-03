import { useEffect, useState } from 'react';

const MOBILE = '(width < 720px)';
const OVERLAY_TOOLS = '(width < 960px)';
const WIDE = '(width >= 1120px)';

function readViewport() {
  return {
    mobile: window.matchMedia(MOBILE).matches,
    overlayTools: window.matchMedia(OVERLAY_TOOLS).matches,
    wide: window.matchMedia(WIDE).matches,
  };
}

export function useWorkspaceViewport(onDesktop: () => void) {
  const [viewport, setViewport] = useState(readViewport);

  useEffect(() => {
    const mobile = window.matchMedia(MOBILE);
    const overlayTools = window.matchMedia(OVERLAY_TOOLS);
    const wide = window.matchMedia(WIDE);
    const update = () => {
      setViewport({
        mobile: mobile.matches,
        overlayTools: overlayTools.matches,
        wide: wide.matches,
      });
      if (!mobile.matches) onDesktop();
    };
    mobile.addEventListener('change', update);
    overlayTools.addEventListener('change', update);
    wide.addEventListener('change', update);
    return () => {
      mobile.removeEventListener('change', update);
      overlayTools.removeEventListener('change', update);
      wide.removeEventListener('change', update);
    };
  }, [onDesktop]);

  return viewport;
}
