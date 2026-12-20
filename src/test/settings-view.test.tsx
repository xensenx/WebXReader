import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { SettingsView } from '../components/settings/SettingsView';
import { LibraryNameField } from '../components/settings/LibraryNameField';
import { DEFAULT_SETTINGS } from '../types/book';
import { SettingsProvider, useSettingsContext } from '../app/providers/SettingsContext';
import * as database from '../core/storage/database';
import { GIGABYTE, MEGABYTE } from '../core/storage/storage-limits';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderSettingsView(initialEntries = ['/settings']) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <SettingsProvider>
        <Routes>
          <Route path="/settings" element={<SettingsView />} />
          <Route path="/" element={<div>Library View Mock</div>} />
        </Routes>
      </SettingsProvider>
    </MemoryRouter>
  );
}

describe('SettingsView master-detail browser-style navigation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders all six dedicated navigation options on the left sidebar', () => {
    renderSettingsView();

    const tabs = screen.getAllByRole('tab');
    expect(tabs).toHaveLength(6);

    expect(screen.getByRole('tab', { name: 'Appearance' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Reading options' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Keyboard shortcuts' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Local storage and privacy' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Private Mode' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Backup and restoration' })).toBeInTheDocument();
  });

  it('defaults to Appearance section and only displays Appearance settings', () => {
    renderSettingsView();

    const appearanceTab = screen.getByRole('tab', { name: 'Appearance' });
    expect(appearanceTab).toHaveAttribute('aria-selected', 'true');

    // Appearance settings should be present
    expect(screen.getByText('Application Theme')).toBeInTheDocument();

    // Other section contents should NOT be present
    expect(screen.queryByText('Default Reading Mode')).not.toBeInTheDocument();
    expect(screen.queryByText('Toggle Fullscreen')).not.toBeInTheDocument();
    expect(screen.queryByText('100% Local-First Promise:')).not.toBeInTheDocument();
    expect(screen.queryByText('Export Library Backup')).not.toBeInTheDocument();
  });

  it('retains the library name draft after a storage failure and allows a retry', async () => {
    const user = userEvent.setup();
    let rejectSave!: (error: Error) => void;
    const pendingSave = new Promise<void>((_resolve, reject) => { rejectSave = reject; });
    const saveSettings = vi.spyOn(database, 'saveSettings')
      .mockReturnValueOnce(pendingSave)
      .mockResolvedValueOnce(undefined);
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
    function HiddenFieldHarness() {
      const { settings, updateSettings } = useSettingsContext();
      return <LibraryNameField value={settings.libraryName ?? ''} onSave={(libraryName) => updateSettings({ libraryName })} />;
    }
    render(<SettingsProvider><HiddenFieldHarness /></SettingsProvider>);

    const input = screen.getByRole('textbox', { name: 'Name your library' });
    const save = screen.getByRole('button', { name: 'Save name' });
    await user.type(input, '  My library  ');
    await user.click(save);
    expect(save).toBeDisabled();
    expect(input).toHaveValue('  My library  ');
    expect(saveSettings).toHaveBeenLastCalledWith(expect.objectContaining({ libraryName: 'My library' }));

    const error = new Error('Storage unavailable');
    await act(async () => rejectSave(error));
    expect(screen.getByRole('alert')).toHaveTextContent('Could not save the library name');
    expect(input).toHaveValue('  My library  ');
    expect(save).toBeEnabled();
    expect(logError).toHaveBeenCalledWith('Failed to save settings:', error);

    await user.click(save);
    await waitFor(() => expect(input).toHaveValue('My library'));
    expect(saveSettings).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(save).toBeDisabled();
  });

  it('restores, saves, and clears the library name field in Appearance', async () => {
    const user = userEvent.setup();
    await database.saveSettings({ ...DEFAULT_SETTINGS, libraryName: 'My reading room' });
    renderSettingsView();

    const input = await screen.findByRole('textbox', { name: 'Name your library' });
    await waitFor(() => expect(input).toHaveValue('My reading room'));
    const save = screen.getByRole('button', { name: 'Save name' });
    expect(save).toBeDisabled();

    await user.clear(input);
    await user.type(input, 'Weekend Shelf');
    await user.click(save);
    await waitFor(async () => expect((await database.getSettings())?.libraryName).toBe('Weekend Shelf'));

    await user.clear(input);
    await user.click(save);
    await waitFor(async () => expect((await database.getSettings())?.libraryName).toBe(''));
  });

  it('configures and persists Books per row grid density options', async () => {
    const user = userEvent.setup();
    renderSettingsView();

    const group = screen.getByRole('radiogroup', { name: 'Books per row' });
    const four = within(group).getByRole('radio', { name: '4 — Default' });
    const five = within(group).getByRole('radio', { name: '5' });
    const six = within(group).getByRole('radio', { name: '6' });
    expect(four).toBeChecked();

    await user.click(five);
    expect(five).toBeChecked();
    await waitFor(async () => expect((await database.getSettings())?.libraryGridColumns).toBe(5));

    await user.click(six);
    expect(six).toBeChecked();
    await waitFor(async () => expect((await database.getSettings())?.libraryGridColumns).toBe(6));
  });

  it('switches to Reading options section and displays only its settings', async () => {
    const user = userEvent.setup();
    renderSettingsView();

    const readingTab = screen.getByRole('tab', { name: 'Reading options' });
    await user.click(readingTab);

    expect(readingTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Appearance' })).toHaveAttribute('aria-selected', 'false');

    // Reading options settings should be visible
    expect(screen.getByText('Default Reading Mode')).toBeInTheDocument();
    expect(screen.getByLabelText('Plain Text Chapter Detection')).toBeInTheDocument();
    expect(screen.getByLabelText('Large import warning size in megabytes')).toBeInTheDocument();

    // Appearance settings should not be visible
    expect(screen.queryByText('Application Theme')).not.toBeInTheDocument();
    expect(screen.queryByText('Toggle Fullscreen')).not.toBeInTheDocument();
  });

  it('switches to Keyboard shortcuts section and displays hotkey reference', async () => {
    const user = userEvent.setup();
    renderSettingsView();

    const shortcutsTab = screen.getByRole('tab', { name: 'Keyboard shortcuts' });
    await user.click(shortcutsTab);

    expect(shortcutsTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('Toggle Fullscreen')).toBeInTheDocument();
    expect(screen.getByText('Table of Contents')).toBeInTheDocument();
    expect(screen.getByText('Reader Settings')).toBeInTheDocument();

    expect(screen.queryByText('Application Theme')).not.toBeInTheDocument();
    expect(screen.queryByText('Default Reading Mode')).not.toBeInTheDocument();
  });

  it('switches to Local storage and privacy section and displays privacy details', async () => {
    const user = userEvent.setup();
    renderSettingsView();

    const privacyTab = screen.getByRole('tab', { name: 'Local storage and privacy' });
    await user.click(privacyTab);

    expect(privacyTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText(/100% Local-First Promise:/i)).toBeInTheDocument();
    expect(screen.getByText('Persistent Storage Status')).toBeInTheDocument();

    expect(screen.queryByText('Application Theme')).not.toBeInTheDocument();
    expect(screen.queryByText('Export Library Backup')).not.toBeInTheDocument();
  });

  it('saves optional limits with independent units and reports library headroom', async () => {
    await database.clearSettings();
    const readSize = vi.spyOn(database, 'getLibraryFileSize').mockResolvedValue(2 * GIGABYTE);
    vi.spyOn(database, 'getStorageEstimate').mockResolvedValue({ usage: 3 * GIGABYTE, quota: 5 * GIGABYTE });
    const user = userEvent.setup();
    renderSettingsView(['/settings?section=storage-privacy']);

    expect(await screen.findByText(/2\.0 GB · Original file sizes/)).toBeInTheDocument();
    expect(screen.getByRole('meter')).toHaveAttribute('aria-valuenow', '60');
    await user.click(screen.getByRole('button', { name: 'Refresh usage' }));
    await waitFor(() => expect(readSize).toHaveBeenCalledTimes(2));

    const file = screen.getByRole('spinbutton', { name: 'Per-file limit' });
    const total = screen.getByRole('spinbutton', { name: 'Total library limit' });
    await user.type(file, '350');
    await user.type(total, '2.5');
    await user.click(screen.getByRole('button', { name: 'Save limits' }));
    await screen.findByText('Storage limits saved.');
    expect(await database.getSettings()).toMatchObject({ importFileLimitBytes: 350 * MEGABYTE, librarySizeLimitBytes: 2.5 * GIGABYTE });
    expect(screen.getByText('512.0 MB left under your limit')).toBeInTheDocument();

    await user.clear(total);
    await user.click(screen.getByRole('button', { name: 'Save limits' }));
    await waitFor(async () => expect((await database.getSettings())?.librarySizeLimitBytes).toBeNull());
    await database.clearSettings();
  });

  it('switches to Backup and restoration section and displays backup controls', async () => {
    const user = userEvent.setup();
    renderSettingsView();

    const backupTab = screen.getByRole('tab', { name: 'Backup and restoration' });
    await user.click(backupTab);

    expect(backupTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('Export Library Backup')).toBeInTheDocument();
    expect(screen.getByText('Restore Library Backup')).toBeInTheDocument();
    expect(screen.getByText('Clear Library Data')).toBeInTheDocument();
    expect(screen.getByText('Reset Site Preferences')).toBeInTheDocument();

    expect(screen.queryByText('Application Theme')).not.toBeInTheDocument();
    expect(screen.queryByText('Default Reading Mode')).not.toBeInTheDocument();
  });

  it('supports initial section selection from URL query params', () => {
    renderSettingsView(['/settings?section=keyboard-shortcuts']);

    const shortcutsTab = screen.getByRole('tab', { name: 'Keyboard shortcuts' });
    expect(shortcutsTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('Toggle Fullscreen')).toBeInTheDocument();
    expect(screen.queryByText('Application Theme')).not.toBeInTheDocument();
  });

  it('supports arrow key navigation across tabs', () => {
    renderSettingsView();

    const appearanceTab = screen.getByRole('tab', { name: 'Appearance' });
    appearanceTab.focus();

    // Arrow down to Reading options
    fireEvent.keyDown(appearanceTab, { key: 'ArrowDown' });
    const readingTab = screen.getByRole('tab', { name: 'Reading options' });
    expect(readingTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('Default Reading Mode')).toBeInTheDocument();

    // Arrow up back to Appearance
    fireEvent.keyDown(readingTab, { key: 'ArrowUp' });
    expect(screen.getByRole('tab', { name: 'Appearance' })).toHaveAttribute('aria-selected', 'true');
  });

  it('navigates back to library on back button click', async () => {
    const user = userEvent.setup();
    renderSettingsView();

    const backButton = screen.getByRole('button', { name: 'Back to Library' });
    await user.click(backButton);

    expect(screen.getByText('Library View Mock')).toBeInTheDocument();
  });
});
