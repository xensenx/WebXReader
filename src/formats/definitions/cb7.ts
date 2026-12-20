/**
 * CB7 Comic Book 7z format definition (.cb7, .7z).
 */

import type { FormatDefinition, FormatParsedData } from '../types';
import { readFileAsArrayBuffer } from '../../utils';

export const cb7Format: FormatDefinition = {
  id: 'cb7',
  label: 'Comic Book 7z (CB7)',
  extensions: ['cb7', '7z'],
  mimeTypes: [
    'application/x-cb7',
    'application/x-cb7-compressed',
    'application/x-7z-compressed',
  ],
  category: 'fixed-layout',
  requiresOriginalFile: true,
  capabilities: {
    continuousScroll: true,
    paginated: true,
    doubleSided: true,
    horizontalScroll: true,
    zoom: true,
    search: false,
    readingDirection: true,
    fitMode: true,
    pageGap: true,
    customTypography: false,
  },
  async parse(file: File, context): Promise<FormatParsedData> {
    const { parseCb7 } = await import('../../core/parsing/cb7-parser');
    const arrayBuffer = await readFileAsArrayBuffer(file);
    const { metadata, tableOfContents, coverImage, readingDirection } = await parseCb7(arrayBuffer, context.privateImport);

    const identifiers = { ...(metadata.identifiers || {}) };
    if (readingDirection) {
      identifiers.readingDirection = readingDirection;
    }

    return {
      metadata: {
        ...metadata,
        identifiers,
      },
      tableOfContents,
      originalFile: arrayBuffer,
      coverImage,
    };
  },
};
