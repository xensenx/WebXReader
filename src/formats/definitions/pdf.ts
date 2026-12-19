/**
 * PDF format definition (.pdf).
 */

import type { FormatDefinition, FormatParsedData } from '../types';
import { readFileAsArrayBuffer } from '../../utils';

export const pdfFormat: FormatDefinition = {
  id: 'pdf',
  label: 'PDF Document',
  extensions: ['pdf'],
  mimeTypes: ['application/pdf'],
  category: 'fixed-layout',
  requiresOriginalFile: true,
  capabilities: {
    continuousScroll: true,
    paginated: true,
    doubleSided: true,
    horizontalScroll: true,
    zoom: true,
    search: true,
    customTypography: false,
  },
  async parse(file: File, context): Promise<FormatParsedData> {
    const { parsePdf } = await import('../../core/parsing/pdf-parser');
    const arrayBuffer = await readFileAsArrayBuffer(file);
    const { metadata, tableOfContents, coverImage } = await parsePdf(arrayBuffer, context.privateImport);

    return {
      metadata,
      tableOfContents,
      originalFile: arrayBuffer,
      coverImage,
    };
  },
};
