/**
 * Type declarations for mammoth library.
 */
declare module 'mammoth' {
  export interface ConversionResult {
    value: string;
    messages: Array<{
      type: string;
      message: string;
    }>;
  }

  export interface RawTextResult {
    value: string;
    messages: Array<{
      type: string;
      message: string;
    }>;
  }

  export interface MammothZipFile {
    exists(name: string): boolean;
    read(name: string, encoding?: string): Promise<string | ArrayBuffer | Uint8Array>;
  }

  export interface ConvertOptions {
    arrayBuffer?: ArrayBuffer;
    buffer?: Buffer | Uint8Array;
    file?: MammothZipFile;
    path?: string;
    styleMap?: string | string[];
    includeDefaultStyleMap?: boolean;
  }

  export const images: {
    imgElement(convert: (image: { readAsArrayBuffer(): Promise<ArrayBuffer> }) => Promise<{ src: string }>): unknown;
  };

  export function convertToHtml(input: ConvertOptions, options?: unknown): Promise<ConversionResult>;
  export function extractRawText(input: ConvertOptions): Promise<RawTextResult>;
}
