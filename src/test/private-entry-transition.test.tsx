import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PrivateEntryTransition } from '../components/private-mode/PrivateEntryTransition';
import type { VaultSession } from '../core/private-storage/vault-session';

function entry(checkAccess = vi.fn<(signal?: AbortSignal) => Promise<void>>().mockResolvedValue(undefined)) {
  const controller = new AbortController();
  const listDocumentIds = vi.fn<() => Promise<string[]>>().mockResolvedValue([]);
  return { controller, checkAccess, listDocumentIds,
    session: { signal: controller.signal, checkAccess, listDocumentIds, readLibraryState: vi.fn().mockResolvedValue({}) } as unknown as VaultSession };
}

const image = () => screen.getByRole('dialog', { name: 'Opening Private Mode' }).querySelector('img')!;
const transition = () => screen.getByRole('dialog', { name: 'Opening Private Mode' });
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const flush = () => act(async () => {});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

let fetchAsset: ReturnType<typeof vi.fn<typeof fetch>>;
let makeUrl: ReturnType<typeof vi.fn<typeof URL.createObjectURL>>;
let revokeUrl: ReturnType<typeof vi.fn<typeof URL.revokeObjectURL>>;

beforeEach(() => {
  vi.useFakeTimers();
  fetchAsset = vi.fn<typeof fetch>().mockResolvedValue({
    ok: true, blob: async () => new Blob(['unchanged asset bytes'], { type: 'image/svg+xml' }),
  } as Response);
  vi.stubGlobal('fetch', fetchAsset);
  let nextUrl = 0;
  makeUrl = vi.fn<typeof URL.createObjectURL>(() => `blob:private-entry-${++nextUrl}`);
  revokeUrl = vi.fn<typeof URL.revokeObjectURL>();
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = makeUrl;
    static revokeObjectURL = revokeUrl;
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('focuses the status on entry and leaves Cancel reachable with Tab', async () => {
  vi.useRealTimers();
  const task = entry();
  const onCancel = vi.fn();
  render(<PrivateEntryTransition session={task.session} onReady={vi.fn()} onFailure={vi.fn()} onCancel={onCancel} />);
  expect(screen.getByRole('status')).toHaveFocus();
  const user = userEvent.setup();
  await user.tab();
  expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(onCancel).toHaveBeenCalledOnce();
});

it('waits for image load, plays once for 3,000 ms, and uses a fresh URL per entry', async () => {
  const first = entry();
  const onReady = vi.fn();
  const firstView = render(<PrivateEntryTransition session={first.session} onReady={onReady} onFailure={vi.fn()} onCancel={vi.fn()} />);
  await flush();
  expect(fetchAsset).toHaveBeenCalledWith('/webxreader-lock-animation.svg', expect.objectContaining({ mode: 'same-origin' }));
  expect(image()).toHaveAttribute('src', 'blob:private-entry-1');
  expect(image()).toHaveAttribute('width', '1320');
  expect(image()).toHaveAttribute('height', '1380');
  expect(first.checkAccess).toHaveBeenCalledTimes(1);

  await advance(400);
  fireEvent.load(image());
  await advance(1_539);
  expect(transition()).not.toHaveAttribute('data-impact');
  await advance(1);
  expect(transition()).toHaveAttribute('data-impact', 'true');
  await advance(1_459);
  expect(onReady).not.toHaveBeenCalled();
  await advance(1);
  expect(onReady).toHaveBeenCalledExactlyOnceWith(first.session, { books: [], unavailable: 0 }, expect.objectContaining({ shelves: [] }));
  expect(first.checkAccess).toHaveBeenCalledTimes(2);
  await advance(5_000);
  expect(onReady).toHaveBeenCalledTimes(1);
  firstView.unmount();
  expect(revokeUrl).toHaveBeenCalledWith('blob:private-entry-1');

  const second = entry();
  render(<PrivateEntryTransition session={second.session} onReady={onReady} onFailure={vi.fn()} onCancel={vi.fn()} />);
  await flush();
  expect(image()).toHaveAttribute('src', 'blob:private-entry-2');
  expect(fetchAsset).toHaveBeenCalledTimes(2);
  expect(makeUrl).toHaveBeenCalledTimes(2);
  fireEvent.load(image());
  await advance(2_999);
  expect(onReady).toHaveBeenCalledTimes(1);
  await advance(1);
  expect(onReady).toHaveBeenLastCalledWith(second.session, { books: [], unavailable: 0 }, expect.objectContaining({ shelves: [] }));
});

it('keeps the same frozen image while initialization outlasts the timeline', async () => {
  const { promise, resolve } = deferred();
  const task = entry();
  task.listDocumentIds.mockReturnValue(promise.then(() => []));
  const onReady = vi.fn();
  render(<PrivateEntryTransition session={task.session} onReady={onReady} onFailure={vi.fn()} onCancel={vi.fn()} />);
  await flush();
  expect(screen.getByRole('status')).toHaveTextContent('Decrypting your files...');
  const original = image();
  fireEvent.load(original);
  await advance(4_000);
  expect(image()).toBe(original);
  expect(revokeUrl).not.toHaveBeenCalled();
  expect(onReady).not.toHaveBeenCalled();
  await act(async () => { resolve(); });
  expect(onReady).toHaveBeenCalledExactlyOnceWith(task.session, { books: [], unavailable: 0 }, expect.objectContaining({ shelves: [] }));
});

it('falls back to a still mark when motion is reduced or the asset fails', async () => {
  const task = entry();
  const onReady = vi.fn();
  const matchMedia = window.matchMedia;
  const preference = vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({ ...matchMedia(query), matches: true }));
  const first = render(<PrivateEntryTransition session={task.session} onReady={onReady} onFailure={vi.fn()} onCancel={vi.fn()} />);
  await flush();
  expect(image()).toHaveAttribute('src', '/webxreader-lock.svg');
  expect(transition()).toHaveAttribute('data-still', 'true');
  expect(transition()).toHaveAttribute('data-impact', 'true');
  expect(fetchAsset).not.toHaveBeenCalled();
  expect(onReady).toHaveBeenCalledTimes(1);
  first.unmount();
  preference.mockRestore();

  fetchAsset.mockRejectedValueOnce(new Error('asset unavailable'));
  render(<PrivateEntryTransition session={task.session} onReady={onReady} onFailure={vi.fn()} onCancel={vi.fn()} />);
  await flush();
  expect(image()).toHaveAttribute('src', '/webxreader-lock.svg');
  expect(transition()).toHaveAttribute('data-still', 'true');
  expect(onReady).toHaveBeenCalledTimes(2);
});

it('stops on failed, revoked or unmounted initialization even when media work finishes later', async () => {
  const { promise, resolve } = deferred();
  const task = entry(vi.fn().mockReturnValue(promise));
  const onReady = vi.fn();
  const onFailure = vi.fn();
  const view = render(<PrivateEntryTransition session={task.session} onReady={onReady} onFailure={onFailure} onCancel={vi.fn()} />);
  await flush();
  fireEvent.load(image());
  act(() => { task.controller.abort(); });
  expect(onFailure).toHaveBeenCalledExactlyOnceWith(task.session);
  view.unmount();
  await act(async () => { resolve(); });
  await advance(4_000);
  expect(onReady).not.toHaveBeenCalled();
  expect(revokeUrl).toHaveBeenCalledWith('blob:private-entry-1');

  const invalid = entry(vi.fn().mockRejectedValue(new Error('Initialization failed')));
  const failedView = render(<PrivateEntryTransition session={invalid.session} onReady={onReady} onFailure={onFailure} onCancel={vi.fn()} />);
  await flush();
  expect(onFailure).toHaveBeenLastCalledWith(invalid.session);
  expect(onReady).not.toHaveBeenCalled();
  failedView.unmount();

  const incomplete = deferred();
  const pending = entry(vi.fn().mockReturnValue(incomplete.promise));
  const abandoned = render(<PrivateEntryTransition session={pending.session} onReady={onReady} onFailure={onFailure} onCancel={vi.fn()} />);
  await flush();
  abandoned.unmount();
  expect(pending.checkAccess.mock.calls[0]?.[0]?.aborted).toBe(true);
  await act(async () => { incomplete.resolve(); });
  await advance(4_000);
  expect(onFailure).toHaveBeenCalledTimes(2);
  expect(onReady).not.toHaveBeenCalled();
});
