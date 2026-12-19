import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import JSZip from 'jszip';
import { createRef } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ReaderPrivacy } from '../features/reader/reader-privacy';
import { SearchPanel } from '../components/reader/SearchPanel';
import { ArchiveReader, type ArchiveReaderHandle } from '../formats/engines/ZipReader';
import { DEFAULT_SETTINGS } from '../types/book';
import { createSyntheticRar, SAMPLE_JPEG } from './comic-test-helpers';
import { createKindleFixture } from './kindle-test-helpers';
import { KINDLE_LIMITS, ParserBudget } from '../core/security/resource-budget';

vi.mock('../core/parsing/pdf-init', () => ({
  pdfjsLib: {
    getDocument: () => ({
      destroy: async () => {},
      promise: Promise.resolve({
        numPages: 4,
        getPage: async () => ({ getViewport: () => ({ width: 600, height: 800 }) }),
      }),
    }),
  },
}));

async function archiveBytes(format: 'zip' | 'rar'): Promise<ArrayBuffer> {
  const files = [
    { name: 'folder/resume.txt', content: Buffer.from('Continue from this entry.') },
    { name: 'folder/second.txt', content: Buffer.from('Start a different entry.') },
  ];
  if (format === 'rar') return createSyntheticRar(files);
  const zip = new JSZip();
  for (const { name, content } of files) zip.file(name, content);
  return zip.generateAsync({ type: 'arraybuffer' });
}

describe('Archive navigation', () => {
  it('reports the Kindle output limit for a nested entry without saving progress for that entry', async () => {
    const zip = new JSZip();
    const encoder = new TextEncoder();
    zip.file('normal.mobi', createKindleFixture([encoder.encode('Readable book')]));
    zip.file('bounded.azw3', createKindleFixture([encoder.encode('First chunk '), encoder.encode('Also a second chunk')], 1, true));
    const ref = createRef<ArchiveReaderHandle>();
    const onProgressUpdate = vi.fn();
    const previous = KINDLE_LIMITS.output;
    try {
      KINDLE_LIMITS.output = 20;
      render(<ArchiveReader ref={ref} fileData={await zip.generateAsync({ type: 'arraybuffer' })} archiveType="zip"
        readerSettings={{ ...DEFAULT_SETTINGS, readingMode: 'scroll' }} onProgressUpdate={onProgressUpdate} />);
      await screen.findByText('bounded.azw3');
      await act(async () => ref.current?.goToEntry('bounded.azw3'));
      expect(await screen.findByText(/failed to open entry: .*decoded output limit/i)).toBeInTheDocument();
      expect(onProgressUpdate).not.toHaveBeenCalled();
      await act(async () => ref.current?.goToEntry('normal.mobi'));
      expect(await screen.findByText('Readable book')).toBeInTheDocument();
    } finally {
      KINDLE_LIMITS.output = previous;
    }
  });
  it.each(['zip', 'rar'] as const)('resumes an entry and opens file search matches in %s', async (format) => {
    const ref = createRef<ArchiveReaderHandle>();
    const onProgressUpdate = vi.fn();
    render(
      <ArchiveReader
        ref={ref} fileData={await archiveBytes(format)} archiveType={format}
        initialSubPath="folder/resume.txt" initialProgressFraction={0.55} initialProgressMode="scroll"
        readerSettings={{ ...DEFAULT_SETTINGS, readingMode: 'scroll' }} onProgressUpdate={onProgressUpdate}
      />,
    );

    expect(await screen.findByText('Continue from this entry.')).toBeInTheDocument();
    expect(onProgressUpdate).not.toHaveBeenCalledWith('folder/resume.txt', 0, 0);
    const matches = await ref.current?.searchEntries('second');
    expect(matches).toHaveLength(1);
    await act(async () => ref.current?.goToEntry(matches![0].chapterId));
    expect(await screen.findByText('Start a different entry.')).toBeInTheDocument();
    expect(onProgressUpdate).toHaveBeenCalledWith('folder/second.txt', 0, 0);
  });

  it('jumps to the saved viewport fraction after a nested PDF lays out', async () => {
    const archive = new JSZip();
    const path = 'folder/book.pdf';
    archive.file(path, new Uint8Array(64));
    const ref = createRef<ArchiveReaderHandle>();
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(2500);
    const clientHeight = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500);
    try {
      const { container } = render(
        <ArchiveReader
          ref={ref} fileData={await archive.generateAsync({ type: 'arraybuffer' })} readingMode="scroll"
          readerSettings={{ ...DEFAULT_SETTINGS, readingMode: 'scroll' }}
        />,
      );
      await screen.findByText('folder');
      await act(async () => ref.current?.goToEntry(path, 0.6));
      await waitFor(() => {
        const viewport = container.querySelector('[data-reader-viewport="pdf-vertical-scroll"]');
        expect(viewport?.scrollTop).toBe(1200);
      });
    } finally {
      height.mockRestore();
      clientHeight.mockRestore();
    }
  });

  it('opens a nested comic bookmark at its saved page fraction and supports zero', async () => {
    const comic = new JSZip();
    for (let page = 1; page <= 5; page++) comic.file(`${page}.jpg`, SAMPLE_JPEG);
    const archive = new JSZip();
    const path = 'folder/book.cbz';
    archive.file(path, await comic.generateAsync({ type: 'uint8array' }));
    const ref = createRef<ArchiveReaderHandle>();
    const onProgressUpdate = vi.fn();
    const { container } = render(
      <ArchiveReader
        ref={ref} fileData={await archive.generateAsync({ type: 'arraybuffer' })} readingMode="paginated"
        readerSettings={{ ...DEFAULT_SETTINGS, readingMode: 'paginated' }} onProgressUpdate={onProgressUpdate}
      />,
    );
    await screen.findByText('folder');
    await act(async () => ref.current?.goToEntry(path, 0.75));
    await waitFor(() => expect(onProgressUpdate).toHaveBeenLastCalledWith(path, 0.75, 3));
    expect(onProgressUpdate).not.toHaveBeenCalledWith(path, 0, 0);
    await act(async () => ref.current?.goToEntry(path, 0));
    await waitFor(() => expect(container.querySelector('[data-comic-viewport="page"]')).toHaveAttribute('data-current-page', '1'));
  });

  it('propagates the outer ZIP budget into nested DOCX and CBZ entries and releases retained bytes on switch', async () => {
    const chargeSpy = vi.spyOn(ParserBudget.prototype, 'charge');
    const releaseSpy = vi.spyOn(ParserBudget.prototype, 'releaseRetained');
    try {
      const docx = new JSZip();
      docx.file(
        '[Content_Types].xml',
        '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
      );
      docx.file(
        'word/document.xml',
        `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${'NestedText '.repeat(80)}</w:t></w:r></w:p></w:body></w:document>`,
      );
      const docxBytes = await docx.generateAsync({ type: 'uint8array' });

      const comic = new JSZip();
      comic.file('1.jpg', SAMPLE_JPEG);
      const comicBytes = await comic.generateAsync({ type: 'uint8array' });

      const outer = new JSZip();
      outer.file('nested.docx', docxBytes);
      outer.file('nested.cbz', comicBytes);

      const ref = createRef<ArchiveReaderHandle>();
      const onProgressUpdate = vi.fn();
      const { unmount } = render(
        <ArchiveReader
          ref={ref}
          fileData={await outer.generateAsync({ type: 'arraybuffer' })}
          archiveType="zip"
          readingMode="paginated"
          readerSettings={{ ...DEFAULT_SETTINGS, readingMode: 'paginated' }}
          onProgressUpdate={onProgressUpdate}
        />,
      );

      await screen.findByText('nested.docx');

      // Open nested CBZ (retains binary buffer against outer ParserBudget)
      await act(async () => ref.current?.goToEntry('nested.cbz'));
      await waitFor(() => expect(chargeSpy).toHaveBeenCalledWith('retained', comicBytes.byteLength));

      // Switch to nested DOCX -> releases retained CBZ bytes & charges outer output for DOCX
      const outputCallsBefore = chargeSpy.mock.calls.filter((c) => c[0] === 'output').length;
      await act(async () => ref.current?.goToEntry('nested.docx'));
      expect(await screen.findByText(/NestedText/)).toBeInTheDocument();
      expect(releaseSpy).toHaveBeenCalledWith(comicBytes.byteLength);
      const outputCallsAfter = chargeSpy.mock.calls.filter((c) => c[0] === 'output').length;
      expect(outputCallsAfter).toBeGreaterThan(outputCallsBefore);

      unmount();
    } finally {
      chargeSpy.mockRestore();
      releaseSpy.mockRestore();
    }
  });

  it('applies browser input privacy attributes to archive and panel search only in private mode', async () => {
    const data = await archiveBytes('zip');
    const ordinary = render(
      <ArchiveReader
        fileData={data}
        archiveType="zip"
        readerSettings={{ ...DEFAULT_SETTINGS, readingMode: 'scroll' }}
      />,
    );
    const ordinaryInput = await screen.findByPlaceholderText('Search archive files…');
    expect(ordinaryInput).not.toHaveAttribute('autocomplete');
    expect(ordinaryInput).not.toHaveAttribute('autocorrect');
    expect(ordinaryInput).not.toHaveAttribute('autocapitalize');
    expect(ordinaryInput).not.toHaveAttribute('spellcheck');
    ordinary.unmount();

    const ref = createRef<ArchiveReaderHandle>();
    const privateView = render(
      <ReaderPrivacy.Provider value={true}>
        <ArchiveReader
          ref={ref}
          fileData={data}
          archiveType="zip"
          readerSettings={{ ...DEFAULT_SETTINGS, readingMode: 'scroll' }}
        />
      </ReaderPrivacy.Provider>,
    );
    const privateInput = await screen.findByPlaceholderText('Search archive files…');
    expect(privateInput).toHaveAttribute('autocomplete', 'off');
    expect(privateInput).toHaveAttribute('autocorrect', 'off');
    expect(privateInput).toHaveAttribute('autocapitalize', 'off');
    expect(privateInput).toHaveAttribute('spellcheck', 'false');
    fireEvent.click(await screen.findByText('folder'));
    fireEvent.change(privateInput, { target: { value: 'second' } });
    expect(await screen.findByText('second.txt')).toBeInTheDocument();
    expect(screen.queryByText('resume.txt')).not.toBeInTheDocument();
    privateView.unmount();

    const chapters = [{ id: 'c1', title: 'Chapter 1', content: '<p>Sensitive passage</p>', level: 0, order: 0 }];
    const ordinarySearch = render(
      <SearchPanel isOpen onClose={() => {}} chapters={chapters} onSelectResult={() => {}} />,
    );
    const ordinaryPanelInput = screen.getByRole('textbox', { name: 'Search this book…' });
    expect(ordinaryPanelInput).not.toHaveAttribute('autocomplete');
    expect(ordinaryPanelInput).not.toHaveAttribute('autocorrect');
    expect(ordinaryPanelInput).not.toHaveAttribute('autocapitalize');
    expect(ordinaryPanelInput).not.toHaveAttribute('spellcheck');
    ordinarySearch.unmount();

    render(
      <SearchPanel isOpen privateMode onClose={() => {}} chapters={chapters} onSelectResult={() => {}} />,
    );
    const privatePanelInput = screen.getByRole('textbox', { name: 'Search this book…' });
    expect(privatePanelInput).toHaveAttribute('autocomplete', 'off');
    expect(privatePanelInput).toHaveAttribute('autocorrect', 'off');
    expect(privatePanelInput).toHaveAttribute('autocapitalize', 'off');
    expect(privatePanelInput).toHaveAttribute('spellcheck', 'false');
    fireEvent.change(privatePanelInput, { target: { value: 'Sensitive' } });
    fireEvent.keyDown(privatePanelInput, { key: 'Enter' });
    expect(await screen.findByText('Found 1 result')).toBeInTheDocument();
  });
});
