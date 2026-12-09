import { afterEach, beforeEach, expect, it, vi } from 'vitest';

function mockBrowser(hostname: string, protocol = 'https:') {
  const update = vi.fn().mockResolvedValue(undefined);
  const unregister = vi.fn().mockResolvedValue(true);
  const serviceWorker = {
    register: vi.fn().mockResolvedValue({ update }),
    getRegistrations: vi.fn().mockResolvedValue([{ unregister }]),
  };
  const caches = {
    keys: vi.fn().mockResolvedValue(['webxreader-shell-v9', 'other-app']),
    delete: vi.fn().mockResolvedValue(true),
  };
  const window = new EventTarget();
  Object.assign(window, { location: { hostname, protocol }, caches });
  vi.stubGlobal('window', window);
  vi.stubGlobal('navigator', { serviceWorker });
  vi.stubGlobal('caches', caches);
  return { window, serviceWorker, update, unregister, caches };
}

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('PROD', true);
  vi.spyOn(document, 'readyState', 'get').mockReturnValue('interactive');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('registers the relative worker after load and immediately checks for updates', async () => {
  const { window, serviceWorker, update } = mockBrowser('reader.example');
  await import('../register-service-worker');

  expect(serviceWorker.register).not.toHaveBeenCalled();
  window.dispatchEvent(new Event('load'));
  window.dispatchEvent(new Event('load'));
  await Promise.resolve();

  expect(serviceWorker.register).toHaveBeenCalledExactlyOnceWith('./sw.js');
  expect(update).toHaveBeenCalledOnce();
});

it('registers after a late load and reports registration failure', async () => {
  const { serviceWorker } = mockBrowser('reader.example');
  const error = new Error('Service worker unavailable');
  serviceWorker.register.mockRejectedValue(error);
  vi.mocked(Object.getOwnPropertyDescriptor(document, 'readyState')!.get!).mockReturnValue('complete');
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  await import('../register-service-worker');

  expect(serviceWorker.register).toHaveBeenCalledExactlyOnceWith('./sw.js');
  expect(log).toHaveBeenCalledWith('SW registration skipped:', error);
});

it.each(['localhost', '127.0.0.1', '[::1]'])('clears stale local workers and only app caches on %s', async (host) => {
  const { serviceWorker, window, unregister, caches } = mockBrowser(host);
  await import('../register-service-worker');
  window.dispatchEvent(new Event('load'));

  expect(unregister).toHaveBeenCalledOnce();
  expect(caches.delete).toHaveBeenCalledExactlyOnceWith('webxreader-shell-v9');
  expect(serviceWorker.register).not.toHaveBeenCalled();
});

it.each([[false, 'https:'], [true, 'file:']])('skips registration with PROD=%s and protocol=%s', async (production, protocol) => {
  vi.stubEnv('PROD', production);
  const { window, serviceWorker } = mockBrowser('reader.example', protocol);
  await import('../register-service-worker');
  window.dispatchEvent(new Event('load'));

  expect(serviceWorker.register).not.toHaveBeenCalled();
  expect(serviceWorker.getRegistrations).not.toHaveBeenCalled();
});
