import { expect, it, vi } from 'vitest';
import { guardPrivateReader } from '../components/private-mode/private-reader-privacy';

it('bridges Escape from publication frames and clears the guards on teardown', () => {
  const stage = document.createElement('main');
  const frame = document.createElement('iframe');
  stage.append(frame);
  document.body.append(stage);
  const onKey = vi.fn();
  const dispose = guardPrivateReader(stage, onKey);
  try {
    const publication = frame.contentDocument!;
    const anchor = publication.createElement('a');
    anchor.href = 'https://example.test/private-sentinel';
    publication.body.append(anchor);
    const key = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    anchor.dispatchEvent(key);
    expect(onKey).toHaveBeenCalledExactlyOnceWith(key);
    const click = new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 });
    expect(anchor.dispatchEvent(click)).toBe(false);
    const copy = new Event('copy', { bubbles: true, cancelable: true });
    expect(anchor.dispatchEvent(copy)).toBe(false);
    dispose();
    anchor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(onKey).toHaveBeenCalledTimes(1);
    expect(anchor.dispatchEvent(new Event('copy', { bubbles: true, cancelable: true }))).toBe(true);
  } finally {
    dispose();
    stage.remove();
  }
});
