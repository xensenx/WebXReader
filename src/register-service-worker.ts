const { hostname, protocol } = window.location;
const isLoopback = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';

if ('serviceWorker' in navigator) {
  const { serviceWorker } = navigator;

  if (isLoopback) {
    void serviceWorker.getRegistrations().then((registrations) => {
      registrations.forEach((registration) => registration.unregister());
    });
    if ('caches' in window) {
      void caches.keys().then((keys) => {
        keys.filter((key) => key.startsWith('webxreader-')).forEach((key) => caches.delete(key));
      });
    }
  } else if (import.meta.env.PROD && (protocol === 'https:' || protocol === 'http:')) {
    const register = () => {
      void serviceWorker.register('./sw.js').then((registration) => registration.update()).catch((error) => {
        console.log('SW registration skipped:', error);
      });
    };

    if (document.readyState === 'complete') register();
    else window.addEventListener('load', register, { once: true });
  }
}
