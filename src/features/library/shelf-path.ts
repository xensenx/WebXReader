export function isShelfId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value);
}

export function getShelfPath(id: string) {
  return `/shelves/${id}`;
}

export function getPathShelfId(path: string) {
  const id = path.split('/')[2];
  return path.startsWith('/shelves/') && isShelfId(id) ? id : undefined;
}

export const bookEntryId = (id: string) => `book:${id}`;
export const shelfEntryId = (id: string) => `shelf:${id}`;
