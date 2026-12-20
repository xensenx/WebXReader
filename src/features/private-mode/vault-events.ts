type VaultEvent = 'revoking' | 'reset' | 'retention' | 'configured' | 'configuration';
const CHANNEL = 'webxreader-private-vault-events';
const listeners = new Set<(event: VaultEvent) => void>();
let channel: BroadcastChannel | undefined;

function receive(event: unknown) {
  if (event !== 'revoking' && event !== 'reset' && event !== 'retention' && event !== 'configured' && event !== 'configuration') return;
  for (const listener of [...listeners]) {
    try { listener(event); } catch { /* One observer cannot prevent other sessions from being revoked. */ }
  }
}

function storageEvent(event: StorageEvent) {
  if (event.key === CHANNEL) receive(event.newValue);
}

export function subscribeVaultEvents(listener: (event: VaultEvent) => void): () => void {
  if (!listeners.size) {
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        channel = new BroadcastChannel(CHANNEL);
        channel.onmessage = (event) => receive(event.data);
      }
    } catch { /* Storage events provide a fallback. */ }
    globalThis.window?.addEventListener('storage', storageEvent);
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

/** Only public lifecycle events cross tabs. Never transmit credentials or catalog data. */
export function publishVaultEvent(event: VaultEvent) {
  // Post first. Local revocation can close the last subscribed channel.
  let sent = false;
  try {
    if (channel) {
      channel.postMessage(event);
      sent = true;
    }
    else if (typeof BroadcastChannel !== 'undefined') {
      const sender = new BroadcastChannel(CHANNEL);
      try { sender.postMessage(event); sent = true; } finally { sender.close(); }
    }
  } catch { /* The durable header remains the storage fence. */ }
  if (!sent) {
    try {
      globalThis.localStorage?.setItem(CHANNEL, event);
      globalThis.localStorage?.removeItem(CHANNEL);
    } catch { /* Storage notifications are best effort. */ }
  }
  receive(event);
}
