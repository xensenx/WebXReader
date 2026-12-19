import ePub, { type Book } from 'epubjs';
import type JSZip from 'jszip';
import { resolveEpubPackagePath } from '../security/url-policy';
import {
  bytesToBase64,
  getZipBudget,
  openBudgetedZip,
  readZipEntryLimited,
  validateZipArchive,
  type ZipBudgetOptions,
} from './zip-budget';

const htmlNamespace = 'http://www.w3.org/1999/xhtml';
const svgNamespace = 'http://www.w3.org/2000/svg';
const textDecoder = new TextDecoder();

const EPUB_MIME_TYPES: Record<string, string> = {
  xhtml: 'application/xhtml+xml',
  html: 'text/html',
  htm: 'text/html',
  xml: 'application/xml',
  opf: 'application/oebps-package+xml',
  ncx: 'application/x-dtbncx+xml',
  svg: 'image/svg+xml',
  css: 'text/css',
  js: 'application/javascript',
  json: 'application/json',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
};

export interface OpenLocalEpubOptions {
  zip?: JSZip;
  budgetOptions?: ZipBudgetOptions;
}

function inferEpubMimeType(path: string, explicit?: string): string | undefined {
  if (explicit) return explicit;
  const ext = path.split('.').pop()?.toLowerCase();
  return ext ? EPUB_MIME_TYPES[ext] : undefined;
}

function parseArchivedDocument(text: string): Document {
  const parser = new DOMParser();
  const xml = parser.parseFromString(text, 'application/xhtml+xml');
  const root = xml.documentElement;
  if (root.localName === 'html' && root.namespaceURI === htmlNamespace && xml.querySelector('body')) return xml;
  if (root.namespaceURI === svgNamespace && root.localName === 'svg') {
    const doc = document.implementation.createDocument(htmlNamespace, 'html');
    doc.documentElement.append(doc.createElementNS(htmlNamespace, 'head'), doc.createElementNS(htmlNamespace, 'body'));
    doc.querySelector('body')?.append(doc.importNode(root, true));
    return doc;
  }

  // A template parses legacy HTML without starting document resource loading.
  // Convert the resulting tree into XML for the EPUB spine and its serializer.
  const template = document.createElement('template');
  template.innerHTML = text;
  const markup = new XMLSerializer().serializeToString(template.content);
  return parser.parseFromString(
    '<html xmlns="' + htmlNamespace + '"><head/><body>' + markup + '</body></html>',
    'application/xhtml+xml',
  );
}

function resolveValidatedZipEntry(zip: JSZip, url: string): { path: string; entry: JSZip.JSZipObject } | null {
  const local = resolveEpubPackagePath(url);
  if (!local) return null;
  const zipKey = local.replace(/^\/+/, '');
  const direct = zipKey ? zip.file(zipKey) : null;
  if (direct) return { path: local, entry: direct };
  try {
    const decoded = decodeURIComponent(zipKey);
    if (decoded !== zipKey) {
      const safeDecoded = resolveEpubPackagePath(decoded);
      const decodedKey = safeDecoded?.replace(/^\/+/, '');
      if (safeDecoded && decodedKey) {
        const entry = zip.file(decodedKey);
        if (entry) return { path: safeDecoded, entry };
      }
    }
  } catch {
    // Ignore malformed percent-encoding
  }
  return null;
}

function createBudgetedEpubArchive(getZip: () => Promise<JSZip>) {
  let resolvedZip: JSZip | undefined;
  let closed = false;
  const urlCache: Record<string, string> = {};

  const loadZip = async () => {
    if (closed) throw new Error('EPUB archive is closed');
    const zip = await getZip();
    if (closed) throw new Error('EPUB archive is closed');
    resolvedZip = zip;
    return zip;
  };

  const archive = {
    get zip() {
      return resolvedZip;
    },
    set zip(value: JSZip | undefined) {
      resolvedZip = value;
    },
    urlCache,
    async check(url: string): Promise<boolean> {
      const zip = await loadZip();
      return resolveValidatedZipEntry(zip, url) !== null;
    },
    async getBlob(url: string, mimeType?: string): Promise<Blob | undefined> {
      const zip = await loadZip();
      const found = resolveValidatedZipEntry(zip, url);
      if (!found) return undefined;
      const bytes = await readZipEntryLimited(found.entry);
      return new Blob([bytes as BlobPart], { type: inferEpubMimeType(found.path, mimeType) });
    },
    async getText(url: string): Promise<string | undefined> {
      const zip = await loadZip();
      const found = resolveValidatedZipEntry(zip, url);
      if (!found) return undefined;
      const bytes = await readZipEntryLimited(found.entry);
      return textDecoder.decode(bytes);
    },
    async getBase64(url: string, mimeType?: string): Promise<string | undefined> {
      const zip = await loadZip();
      const found = resolveValidatedZipEntry(zip, url);
      if (!found) return undefined;
      const bytes = await readZipEntryLimited(found.entry);
      const mime = inferEpubMimeType(found.path, mimeType) ?? '';
      return `data:${mime};base64,${bytesToBase64(bytes)}`;
    },
    async createUrl(url: string, options?: { base64?: boolean }): Promise<string> {
      const local = resolveEpubPackagePath(url);
      if (!local) throw new Error('Invalid EPUB package reference');
      const cached = urlCache[url] ?? urlCache[local];
      if (cached) return cached;

      const zip = await loadZip();
      const found = resolveValidatedZipEntry(zip, local);
      if (!found) throw new Error(`File not found in the epub: ${url}`);

      const bytes = await readZipEntryLimited(found.entry);
      if (closed) throw new Error('EPUB archive is closed');
      const mime = inferEpubMimeType(found.path) ?? 'application/octet-stream';
      if (options?.base64) {
        const dataUrl = `data:${mime};base64,${bytesToBase64(bytes)}`;
        urlCache[url] = dataUrl;
        urlCache[local] = dataUrl;
        return dataUrl;
      }

      const blobUrl = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime }));
      urlCache[url] = blobUrl;
      urlCache[local] = blobUrl;
      return blobUrl;
    },
    revokeUrl(url: string): void {
      const cached = urlCache[url];
      if (cached && cached.startsWith('blob:')) {
        URL.revokeObjectURL(cached);
      }
      delete urlCache[url];
    },
    async request(url: string, type?: string): Promise<unknown> {
      const local = resolveEpubPackagePath(url);
      if (!local) throw new Error('Invalid EPUB package reference');
      if ((!type && /\.(?:x?html?|svg)$/i.test(local)) ||
          (type && /^(?:x?html?|svg)$/.test(type))) {
        const text = await archive.getText(local);
        if (typeof text !== 'string') throw new Error('Missing EPUB document');
        return parseArchivedDocument(text);
      }
      if (type === 'blob') {
        const blob = await archive.getBlob(local);
        if (!blob) throw new Error(`File not found in the epub: ${url}`);
        return blob;
      }
      if (type === 'json' || (!type && /\.json$/i.test(local))) {
        const text = await archive.getText(local);
        if (typeof text !== 'string') throw new Error(`File not found in the epub: ${url}`);
        return JSON.parse(text);
      }
      if (
        type === 'xml' ||
        type === 'opf' ||
        type === 'ncx' ||
        type === 'document' ||
        (!type && /\.(?:xml|opf|ncx)$/i.test(local))
      ) {
        const text = await archive.getText(local);
        if (typeof text !== 'string') throw new Error(`File not found in the epub: ${url}`);
        return new DOMParser().parseFromString(text, 'application/xml');
      }
      const text = await archive.getText(local);
      if (typeof text !== 'string') throw new Error(`File not found in the epub: ${url}`);
      return text;
    },
    destroy(): void {
      closed = true;
      for (const value of new Set(Object.values(urlCache))) {
        if (value.startsWith('blob:')) URL.revokeObjectURL(value);
      }
      for (const key of Object.keys(urlCache)) {
        delete urlCache[key];
      }
      resolvedZip = undefined;
    },
  };

  return archive;
}

/** Open an archived EPUB with WebXReader owning ZIP budgeting and resource substitution. */
export function openLocalEpub(bytes: ArrayBuffer, options?: OpenLocalEpubOptions): Book {
  const book = ePub({
    replacements: 'none',
    requestMethod: async () => {
      throw new Error('EPUB publication resources must come from the local archive');
    },
  } as never);

  let zipPromise: Promise<JSZip> | null = null;
  const getValidatedZip = () => {
    if (!zipPromise) {
      zipPromise = options?.zip
        ? Promise.resolve(
            getZipBudget(options.zip) ? options.zip : validateZipArchive(options.zip, options.budgetOptions),
          )
        : openBudgetedZip(bytes, options?.budgetOptions);
    }
    return zipPromise;
  };

  const archive = createBudgetedEpubArchive(getValidatedZip);
  const mutableBook = book as unknown as {
    archive?: typeof archive;
    opened?: Promise<unknown>;
    replacements?: () => Promise<void>;
    unarchive?: () => Promise<unknown>;
    opening?: { reject: (err: unknown) => void };
    loaded?: { manifest?: Promise<unknown> };
    loading?: { manifest?: { reject: (err: unknown) => void }; navigation?: { reject: (err: unknown) => void } };
    loadNavigation?: (...args: unknown[]) => Promise<unknown>;
  };
  mutableBook.archive = archive;
  mutableBook.replacements = async () => {};
  mutableBook.unarchive = async () => {
    const zip = await getValidatedZip();
    archive.zip = zip;
    mutableBook.archive = archive;
    return zip;
  };

  const loadNavigation = mutableBook.loadNavigation?.bind(book);
  if (loadNavigation) {
    // EPUB.js attaches a success-only continuation here. Settle book.ready
    // when navigation fails so import and reader initialization can clean up.
    mutableBook.loadNavigation = (...args) => loadNavigation(...args).catch((error) => {
      mutableBook.loading?.navigation?.reject(error);
    });
  }
  void book.ready.catch(() => {});
  mutableBook.opened?.catch(() => {});
  mutableBook.loaded?.manifest?.catch(() => {});
  void book.open(bytes as unknown as string, 'binary').catch((err) => {
    mutableBook.loading?.manifest?.reject(err);
  });

  return book;
}
