import { render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mNk+M/AwMDEwMDAAMYAAQMAA4d/nOIAAAAASUVORK5CYII=', 'base64');

vi.mock('../core/parsing/sevenzip-extractor', async (importOriginal) => ({
  ...await importOriginal<typeof import('../core/parsing/sevenzip-extractor')>(),
  // CBR/CB7 sessions type page blobs from the entry's file extension.
  openComicArchiveSession: async () => ({
    pageNames: ['001.jpg'],
    getPageData: async () => new Uint8Array(png),
    getPageBlob: async () => new Blob([new Uint8Array(png)], { type: 'image/jpeg' }),
    close: vi.fn(),
  }),
}));

import { CbzReader } from '../formats/engines/CbzReader';

afterEach(() => vi.unstubAllGlobals());

describe('comic page MIME types', () => {
  it('shows a validated PNG page stored under a .jpg name with its detected type', async () => {
    const created: Blob[] = [];
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn((blob: Blob) => { created.push(blob); return 'blob:http://localhost:3000/page'; });
      static revokeObjectURL = vi.fn();
    });
    render(<CbzReader fileData={new ArrayBuffer(64)} format="cbr" readingMode="paginated" onProgressUpdate={vi.fn()} />);

    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0].type).toBe('image/png');
    expect(new Uint8Array(await created[0].arrayBuffer())).toEqual(new Uint8Array(png));
  });
});
