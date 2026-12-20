import { describe, it, expect, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { Button } from '../components/common/Button';
import { EmptyState } from '../components/common/EmptyState';
import { Modal } from '../components/common/Modal';
import { SearchInput } from '../components/common/SearchInput';
import { BookList } from '../components/library/BookList';
import { ImportDialog } from '../components/library/ImportDialog';
import type { Book } from '../types/book';
import { BookOpen } from 'lucide-react';

describe('Common UI Components', () => {
  it('renders Button with variants and handles clicks', () => {
    const handleClick = vi.fn();
    render(
      <Button variant="primary" onClick={handleClick}>
        Click Me
      </Button>
    );

    const button = screen.getByRole('button', { name: /click me/i });
    expect(button).toBeInTheDocument();

    fireEvent.click(button);
    expect(handleClick).toHaveBeenCalledTimes(1);
  });

  it.each(['First', 'Second'])('keeps the body locked when the %s modal closes first', (firstToClose) => {
    function dialogs(closed?: string) {
      return ['First', 'Second'].map((title) => (
        <Modal key={title} isOpen={title !== closed} title={title} onClose={() => {}}>
          Modal content
        </Modal>
      ));
    }

    const originalOverflow = document.body.style.overflow;
    document.body.style.overflow = 'scroll';
    const view = render(dialogs());
    try {
      expect(document.body.style.overflow).toBe('hidden');
      view.rerender(dialogs(firstToClose));
      expect(document.body.style.overflow).toBe('hidden');
      view.unmount();
      expect(document.body.style.overflow).toBe('scroll');
    } finally {
      view.unmount();
      document.body.style.overflow = originalOverflow;
    }
  });

  it('renders EmptyState with icon, title, description, and action button', () => {
    const handleAction = vi.fn();
    render(
      <EmptyState
        icon={BookOpen}
        title="Empty Bookshelf"
        description="No books found in your library."
        action={{ label: 'Import Book', onClick: handleAction }}
      />
    );

    expect(screen.getByText('Empty Bookshelf')).toBeInTheDocument();
    expect(screen.getByText('No books found in your library.')).toBeInTheDocument();

    const actionBtn = screen.getByRole('button', { name: /import book/i });
    fireEvent.click(actionBtn);
    expect(handleAction).toHaveBeenCalledTimes(1);
  });

  it('renders SearchInput and allows typing with clear button', () => {
    const handleChange = vi.fn();
    render(
      <SearchInput
        placeholder="Search books…"
        onChange={handleChange}
      />
    );

    const input = screen.getByPlaceholderText('Search books…') as HTMLInputElement;
    expect(input).toBeInTheDocument();

    fireEvent.change(input, { target: { value: 'fantasy' } });
    expect(input.value).toBe('fantasy');

    // Clear button appears
    const clearBtn = screen.getByLabelText('Clear search');
    expect(clearBtn).toBeInTheDocument();
    fireEvent.click(clearBtn);
    expect(input.value).toBe('');
  });

  it('ignores intermediate keystrokes for SearchInput history, dismisses on outside pointerdown, and isolates private mode', () => {
    vi.useFakeTimers();
    try {
      const onChange = vi.fn();
      const onCommitQuery = vi.fn();

      const { rerender } = render(
        <div>
          <SearchInput
            value=""
            onChange={onChange}
            history={['First', 'Second']}
            onCommitQuery={onCommitQuery}
          />
          <button type="button">Outside</button>
        </div>
      );

      const input = screen.getByRole('textbox', { name: 'Search…' });
      expect(input).not.toHaveAttribute('autocomplete');
      expect(input).not.toHaveAttribute('autocorrect');
      expect(input).not.toHaveAttribute('autocapitalize');
      expect(input).not.toHaveAttribute('spellcheck');
      fireEvent.focus(input);
      expect(screen.getByRole('listbox', { name: 'Recent searches' })).toBeInTheDocument();

      // Outside pointerdown dismisses dropdown
      fireEvent.pointerDown(screen.getByRole('button', { name: 'Outside' }));
      expect(screen.queryByRole('listbox', { name: 'Recent searches' })).not.toBeInTheDocument();

      // Intermediate keystrokes are not recorded until pause/submit
      fireEvent.change(input, { target: { value: 'D' } });
      vi.advanceTimersByTime(150);
      fireEvent.change(input, { target: { value: 'Du' } });
      vi.advanceTimersByTime(150);
      fireEvent.change(input, { target: { value: 'Dune' } });
      expect(onCommitQuery).not.toHaveBeenCalled();

      vi.advanceTimersByTime(950);
      expect(onCommitQuery).toHaveBeenCalledTimes(1);
      expect(onCommitQuery).toHaveBeenCalledWith('Dune');

      // Private mode hides normal history and blocks recording
      rerender(
        <SearchInput
          value=""
          onChange={onChange}
          history={['First', 'Second']}
          onCommitQuery={onCommitQuery}
          privateMode
        />
      );
      const privateInput = screen.getByRole('textbox', { name: 'Search…' });
      expect(privateInput).toHaveAttribute('autocomplete', 'off');
      expect(privateInput).toHaveAttribute('autocorrect', 'off');
      expect(privateInput).toHaveAttribute('autocapitalize', 'off');
      expect(privateInput).toHaveAttribute('spellcheck', 'false');
      fireEvent.focus(privateInput);
      expect(screen.queryByRole('listbox', { name: 'Recent searches' })).not.toBeInTheDocument();
      fireEvent.change(privateInput, { target: { value: 'Secret' } });
      fireEvent.keyDown(privateInput, { key: 'Enter' });
      expect(onChange).toHaveBeenLastCalledWith('Secret');
      expect(onCommitQuery).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores history navigation and Enter while composing in SearchInput', () => {
    const onChange = vi.fn();
    const onCommitQuery = vi.fn();
    render(<SearchInput history={['Dune']} onChange={onChange} onCommitQuery={onCommitQuery} />);
    const input = screen.getByRole('textbox', { name: 'Search…' });

    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: 'ArrowDown', isComposing: true });
    expect(input).not.toHaveAttribute('aria-activedescendant');

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(onChange).not.toHaveBeenCalled();
    expect(onCommitQuery).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: '砂丘' } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(onChange).not.toHaveBeenCalled();
    expect(onCommitQuery).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledExactlyOnceWith('砂丘');
    expect(onCommitQuery).toHaveBeenCalledExactlyOnceWith('砂丘');
  });

  it('imports every file in a multi-file selection', async () => {
    const onImportSuccess = vi.fn().mockResolvedValue(undefined);
    const first = new File(['Chapter One\nFirst book'], 'first-batch-book.txt', { type: 'text/plain' });
    const second = new File(['Chapter One\nSecond book'], 'second-batch-book.txt', { type: 'text/plain' });

    render(
      <ImportDialog
        isOpen
        onClose={vi.fn()}
        onImportSuccess={onImportSuccess}
        onOpenExisting={vi.fn()}
        initialFiles={[first, second]}
      />
    );

    await waitFor(() => expect(onImportSuccess).toHaveBeenCalledTimes(2), { timeout: 3000 });
    expect(screen.getByRole('dialog', { name: 'Import Results' })).toBeInTheDocument();
    expect(screen.getByText('first-batch-book.txt')).toBeInTheDocument();
    expect(screen.getByText('second-batch-book.txt')).toBeInTheDocument();
  });

  it('renders rich BookList metadata hierarchy, cover fallback, progress, tags, and menu/selection parity', () => {
    const sampleBook: Book = {
      id: 'b-list-1',
      title: 'The Left Hand of Darkness',
      author: '',
      description: '',
      language: 'en',
      publisher: 'Ace',
      publicationDate: '1969',
      identifiers: {},
      sourceFormat: 'epub',
      originalFilename: 'left-hand.epub',
      fileSize: 2048,
      contentHash: 'lh-hash',
      coverImage: 'blob:invalid-cover',
      importedAt: Date.now() - 3600_000,
      updatedAt: Date.now(),
      userTags: ['Sci-Fi', 'Classic', 'Hugo'],
      userRating: 5,
      favorite: true,
      archived: false,
      readingStatus: 'reading',
      lastOpenedAt: Date.now() - 60_000,
      tableOfContents: [],
      totalChapters: 20,
    };

    const onOpen = vi.fn();
    const onToggleSelection = vi.fn();
    const onToggleFavorite = vi.fn();
    const actions = {
      onAddToSeries: vi.fn(),
      onEdit: vi.fn(),
      onToggleFavorite,
      onUpdateStatus: vi.fn(),
      onToggleArchive: vi.fn(),
      onExport: vi.fn(),
      onDelete: vi.fn(),
    };

    const { rerender, container } = render(
      <BookList
        book={sampleBook}
        progress={0.42}
        volumeLabel="Volume 4"
        showSourceDetails
        onOpen={onOpen}
        actions={actions}
      />
    );

    const coverImg = container.querySelector('img');
    expect(coverImg).toHaveAttribute('loading', 'lazy');
    expect(coverImg).toHaveAttribute('decoding', 'async');

    // Organized metadata hierarchy
    expect(screen.getByText('Volume 4')).toBeInTheDocument();
    expect(screen.getByText('The Left Hand of Darkness')).toBeInTheDocument();
    expect(screen.getByText('Unknown Author')).toBeInTheDocument();
    expect(screen.getByText('left-hand.epub')).toBeInTheDocument();
    expect(screen.getByText('epub')).toBeInTheDocument();
    expect(screen.getByText('reading')).toBeInTheDocument();
    expect(screen.getByLabelText('Rated 5 out of 5')).toHaveTextContent('5');
    expect(screen.getByText('Sci-Fi')).toBeInTheDocument();
    expect(screen.getByText('Classic')).toBeInTheDocument();
    expect(screen.getByText('+1')).toBeInTheDocument();
    expect(screen.getByText('42% read')).toBeInTheDocument();

    // Context menu stays interactive without triggering row open
    fireEvent.click(screen.getByRole('button', { name: 'Actions for The Left Hand of Darkness' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove Favorite' }));
    expect(onToggleFavorite).toHaveBeenCalledWith('b-list-1');
    expect(onOpen).not.toHaveBeenCalled();

    // Cover load failures fall back through format/initial artwork cleanly
    if (coverImg) {
      fireEvent.error(coverImg);
      const secondImg = container.querySelector('img');
      if (secondImg) fireEvent.error(secondImg);
    }
    expect(screen.getByText('T')).toBeInTheDocument();

    // Selection mode swaps role to checkbox, preserves selectionIndex & keyboard Enter/Space
    rerender(
      <BookList
        book={sampleBook}
        progress={0.42}
        selectionMode
        selected
        selectionIndex={2}
        onOpen={onOpen}
        onToggleSelection={onToggleSelection}
      />
    );
    const checkboxRow = screen.getByRole('checkbox', { name: /The Left Hand of Darkness/ });
    expect(checkboxRow).toBeChecked();
    expect(checkboxRow).toHaveAttribute('aria-description', 'Selection position 2');
    fireEvent.keyDown(checkboxRow, { key: 'Enter' });
    expect(onToggleSelection).toHaveBeenCalledWith('b-list-1');
  });
});
