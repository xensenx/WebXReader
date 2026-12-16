import { detectFormatFromFilename, detectFormatFromMimeType, getAllSupportedExtensions, getFormat } from '../../formats';
import { getFormatImportLimit } from '../../formats/import-limits';
import { formatFileSize, getFileExtension, readFileAsArrayBuffer } from '../../utils';

export async function validateImportFile(file: File) {
  if (file.size === 0) throw new Error('The selected file is empty (0 bytes).');
  let format = detectFormatFromFilename(file.name) ?? detectFormatFromMimeType(file.type);
  if (!format && file.size >= 8) {
    try {
      const header = await readFileAsArrayBuffer(file.slice(0, 32));
      const { validateAndDetectImageFormat } = await import('../../core/parsing/image-parser');
      format = getFormat(validateAndDetectImageFormat(new Uint8Array(header))) ?? null;
    } catch {
      // No recognized binary image signature.
    }
  }
  if (!format) {
    const ext = getFileExtension(file.name) || (file.type ? file.type.split('/')[1] : 'unknown');
    throw new Error(`Unsupported file type: "${ext}". Supported formats: ${getAllSupportedExtensions().join(', ')}`);
  }
  const limit = getFormatImportLimit(format.id);
  if (file.size > limit) throw new Error(`${format.label} files have a ${formatFileSize(limit)} import limit.`);
  return format;
}

export function titleFromFilename(filename: string): string {
  const ext = getFileExtension(filename);
  const name = ext ? filename.slice(0, -(ext.length + 1)) : filename;
  return name.replace(/[_\-.]+/g, ' ').trim() || 'Untitled';
}

export function configuredFileLimitError(size: number, limit: number | null | undefined): string | undefined {
  if (limit != null && size > limit) {
    return `This file exceeds your ${formatFileSize(limit)} per-file limit. Change it in Settings → Local storage and privacy.`;
  }
}
