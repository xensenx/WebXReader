import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { SidePanelProvider } from '../app/providers/SidePanelContext';
import { MainPageHeader } from '../components/common/MainPageHeader';

afterEach(cleanup);

it('opens the Beta notice and restores focus to the badge when dismissed', async () => {
  const scroll = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  try {
    const user = userEvent.setup();
    render(<MemoryRouter><SidePanelProvider><MainPageHeader /></SidePanelProvider></MemoryRouter>);
    const badge = screen.getByRole('button', { name: 'Beta' });
    badge.focus();
    await user.keyboard('{Enter}');
    const dialog = screen.getByRole('dialog', { name: 'WebXReader Beta' });
    expect(badge).toHaveAttribute('aria-expanded', 'true');
    expect(dialog).toHaveTextContent('This app is still a work in progress!');
    expect(dialog).toHaveTextContent('Contributors are welcome!');
    const link = within(dialog).getByRole('link', { name: 'Report an issue on GitHub' });
    expect(link).toHaveAttribute('href', 'https://github.com/xensenx/WebXReader/issues');
    const guide = within(dialog).getByRole('link', { name: 'Read the contributing guide' });
    expect(guide).toHaveAttribute('href', 'https://github.com/xensenx/WebXReader/blob/main/CONTRIBUTING.md');
    const close = within(dialog).getByRole('button', { name: 'Close dialog' });
    await waitFor(() => expect(close).toHaveFocus());
    await user.tab();
    expect(link).toHaveFocus();
    await user.tab();
    expect(guide).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(dialog).not.toBeInTheDocument();
    expect(badge).toHaveFocus();
  } finally {
    scroll.mockRestore();
  }
});

it('exposes secondary menu destinations as links', async () => {
  const user = userEvent.setup();
  render(<MemoryRouter><SidePanelProvider><MainPageHeader /></SidePanelProvider></MemoryRouter>);
  await user.click(screen.getByRole('button', { name: 'Open menu' }));

  for (const [name, path] of [
    ['Settings', '/settings'],
    ['Privacy Policy', '/privacy-policy'],
    ['Terms of Use', '/terms-of-use'],
    ['About', '/about'],
  ]) {
    expect(screen.getByRole('link', { name })).toHaveAttribute('href', path);
  }
});

it('leaves modified secondary link clicks to the browser', async () => {
  const user = userEvent.setup();
  render(<MemoryRouter><SidePanelProvider><MainPageHeader /></SidePanelProvider></MemoryRouter>);
  await user.click(screen.getByRole('button', { name: 'Open menu' }));

  let defaultPrevented = true;
  document.addEventListener('click', (event) => {
    defaultPrevented = event.defaultPrevented;
    event.preventDefault();
  }, { once: true });
  fireEvent.click(screen.getByRole('link', { name: 'Terms of Use' }), { ctrlKey: true });
  expect(defaultPrevented).toBe(false);
});

it('keeps Tab navigation in the active dialog and restores focus on Escape', async () => {
  const user = userEvent.setup();
  render(<MemoryRouter><SidePanelProvider><MainPageHeader /></SidePanelProvider></MemoryRouter>);
  const toggle = screen.getByRole('button', { name: 'Open menu' });
  await user.click(toggle);
  const menu = screen.getByRole('dialog', { name: 'Menu' });
  const close = screen.getByRole('button', { name: 'Close menu' });
  const donate = screen.getByRole('button', { name: 'Donate' });
  expect(close).toHaveFocus();
  await user.tab({ shift: true });
  expect(donate).toHaveFocus();
  await user.tab();
  expect(close).toHaveFocus();
  await user.tab();
  expect(screen.getByRole('button', { name: 'Library' })).toHaveFocus();

  for (const shiftKey of [false, true]) {
    menu.focus();
    await user.tab({ shift: shiftKey });
    expect(shiftKey ? donate : close).toHaveFocus();
  }

  await user.click(donate);
  const dialog = screen.getByRole('dialog', { name: 'Donate' });
  const donationClose = screen.getByRole('button', { name: 'Close donation details' });
  const support = screen.getByRole('link', { name: 'Support on Ko-fi' });
  expect(menu.parentElement).toHaveAttribute('inert');
  expect(menu.parentElement).toHaveAttribute('aria-hidden', 'true');
  expect(donationClose).toHaveFocus();
  await user.tab({ shift: true });
  expect(support).toHaveFocus();
  await user.tab();
  expect(donationClose).toHaveFocus();
  await user.tab();
  expect(support).toHaveFocus();

  for (const shiftKey of [false, true]) {
    dialog.focus();
    await user.tab({ shift: shiftKey });
    expect(shiftKey ? support : donationClose).toHaveFocus();
    toggle.focus();
    fireEvent.keyDown(toggle, { key: 'Tab', shiftKey });
    expect(shiftKey ? support : donationClose).toHaveFocus();
  }

  await user.keyboard('{Escape}');
  expect(donate).toHaveFocus();
  expect(menu.parentElement).not.toHaveAttribute('inert');
  await user.keyboard('{Escape}');
  expect(toggle).toHaveFocus();
});

it('returns focus when donation details are dismissed with the close button or backdrop', async () => {
  const user = userEvent.setup();
  render(<MemoryRouter><SidePanelProvider><MainPageHeader /></SidePanelProvider></MemoryRouter>);
  await user.click(screen.getByRole('button', { name: 'Open menu' }));
  const donate = screen.getByRole('button', { name: 'Donate' });
  await user.click(donate);
  await user.click(screen.getByRole('button', { name: 'Close donation details' }));
  expect(donate).toHaveFocus();
  await user.click(donate);
  fireEvent.click(screen.getByRole('dialog', { name: 'Donate' }).parentElement!);
  expect(donate).toHaveFocus();
});
