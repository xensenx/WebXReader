import { createContext, useContext } from 'react';

/** Viewer behavior only. Storage always comes from the explicit ReaderData adapter. */
export const ReaderPrivacy = createContext(false);
export function useReaderPrivacy() { return useContext(ReaderPrivacy); }

const epubLocators = new WeakMap<Document, (range: Range) => string>();

export function registerPrivateEpubLocator(doc: Document, locator: (range: Range) => string) {
  epubLocators.set(doc, locator);
}

export function privateEpubSelectionCfi(doc: Document, range: Range): string | undefined {
  try { return epubLocators.get(doc)?.(range); }
  catch { return undefined; }
}
