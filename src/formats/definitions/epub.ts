/**
 * EPUB format definition (.epub).
 */

import type { FormatDefinition, FormatParsedData } from '../types';
import { readFileAsArrayBuffer } from '../../utils';

export const epubFormat: FormatDefinition = {
  id: 'epub',
  label: 'EPUB Book',
  extensions: ['epub'],
  mimeTypes: ['application/epub+zip'],
  category: 'reflowable',
  requiresOriginalFile: true,
  capabilities: {
    continuousScroll: true,
    paginated: false,
    doubleSided: true,
    horizontalScroll: true,
    zoom: true,
    search: true,
    customTypography: true,
  },
  async parse(file: File): Promise<FormatParsedData> {
    const { parseEpub } = await import('../../core/parsing/epub-parser');
    const arrayBuffer = await readFileAsArrayBuffer(file);
    const { metadata, tableOfContents, coverImage } = await parseEpub(arrayBuffer);

    return {
      metadata,
      tableOfContents,
      originalFile: arrayBuffer,
      coverImage,
    };
  },
};
