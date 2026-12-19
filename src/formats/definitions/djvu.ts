/**
 * DjVu format definition (.djvu, .djv).
 */

import type { FormatDefinition, FormatParsedData } from '../types';
import { readFileAsArrayBuffer } from '../../utils';

export const djvuFormat: FormatDefinition = {
  id: 'djvu',
  label: 'DjVu Document',
  extensions: ['djvu', 'djv'],
  mimeTypes: ['image/vnd.djvu', 'image/x-djvu'],
  category: 'fixed-layout',
  requiresOriginalFile: true,
  capabilities: {
    continuousScroll: true,
    paginated: true,
    doubleSided: false,
    zoom: true,
    search: true,
    customTypography: false,
  },
  async parse(file: File, context): Promise<FormatParsedData> {
    const { parseDjvu } = await import('../../core/parsing/djvu-parser');
    const arrayBuffer = await readFileAsArrayBuffer(file);
    const { metadata, tableOfContents, coverImage, rawText } = await parseDjvu(arrayBuffer, context.privateImport ? { maxTextPages: 0, quiet: true } : undefined);

    return {
      metadata,
      tableOfContents,
      originalFile: arrayBuffer,
      coverImage,
      rawText,
    };
  },
};
