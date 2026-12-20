import { parseSevenZipComic } from './sevenzip-extractor';

/** Parse a CBR (Comic Book RAR) archive. */
export function parseCbr(arrayBuffer: ArrayBuffer, quiet?: boolean) {
  return parseSevenZipComic(arrayBuffer, 'cbr', undefined, quiet);
}
