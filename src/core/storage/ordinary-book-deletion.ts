const CHANNEL = 'webxreader-ordinary-books-deleted';
type Deletion = readonly string[] | null;
const listeners = new Set<(ids: Deletion) => void>();
let channel: BroadcastChannel | undefined;

function notify(ids: Deletion) {
  for (const listener of [...listeners]) {
    try { listener(ids); } catch { /* A reader observer cannot affect the committed deletion. */ }
  }
}

function storageEvent(event: StorageEvent) {
  if (event.key === CHANNEL && event.newValue === 'changed') notify(null);
}

export function subscribeOrdinaryBookDeletion(listener: (ids: Deletion) => void) {
  if (!listeners.size && typeof window !== 'undefined') {
    try {
      channel = new window.BroadcastChannel(CHANNEL);
      channel.onmessage = ({ data }: MessageEvent<unknown>) => {
        if (data === null || (Array.isArray(data) && data.every((id) => typeof id === 'string'))) notify(data);
      };
    } catch { /* The storage event is the fallback. */ }
    window.addEventListener('storage', storageEvent);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      channel?.close();
      channel = undefined;
      globalThis.window?.removeEventListener('storage', storageEvent);
    }
  };
}

/** Publish only after the ordinary transaction commits. */
export function publishOrdinaryBookDeletion(ids: Deletion) {
  notify(ids);
  if (typeof window === 'undefined') return;
  try {
    if (channel) channel.postMessage(ids);
    else {
      const sender = new window.BroadcastChannel(CHANNEL);
      try { sender.postMessage(ids); } finally { sender.close(); }
    }
  } catch {
    try {
      window.localStorage.setItem(CHANNEL, 'changed');
      window.localStorage.removeItem(CHANNEL);
    } catch { /* Each persistence transaction still checks the parent book. */ }
  }
}
