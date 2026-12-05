import ePub from 'epubjs';
import { resolveEpubPackagePath } from '../security/url-policy';

const htmlNamespace = 'http://www.w3.org/1999/xhtml';
const svgNamespace = 'http://www.w3.org/2000/svg';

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

/** Open an archived EPUB with WebXReader owning resource substitution. */
export function openLocalEpub(bytes: ArrayBuffer) {
  const book = ePub(bytes, { replacements: 'none', requestMethod: async () => {
    throw new Error('EPUB publication resources must come from the local archive');
  } });

  // In epub.js 0.3.93 unarchive creates the archive synchronously, then opens
  // the ZIP asynchronously. Its archived path calls replacements even for "none".
  const archive = book.archive;
  if (!archive) return book;
  Object.assign(book, { replacements: async () => {} });
  const request = archive.request.bind(archive);
  archive.request = async (url, type) => {
    const local = resolveEpubPackagePath(url);
    if (!local) throw new Error('Invalid EPUB package reference');
    if ((!type && /\.(?:x?html?|svg)$/i.test(local)) ||
        (type && /^(?:x?html?|svg)$/.test(type))) {
      const text = await archive.getText(local);
      if (typeof text !== 'string') throw new Error('Missing EPUB document');
      return parseArchivedDocument(text);
    }
    return request(local, type);
  };
  return book;
}
