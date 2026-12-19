import { useEffect, useState, type RefObject } from 'react';
import { Highlighter } from 'lucide-react';
import type { ReaderData } from '../../features/reader/reader-data';
import { privateEpubSelectionCfi } from '../../features/reader/reader-privacy';
import type { Annotation, Bookmark, ReadingProgress } from '../../types/book';
import { generateId } from '../../utils';
import { findTextRange } from '../../utils/text-search';
import { Button } from '../common/Button';
import { Modal } from '../common/Modal';
import theme from '../private-mode/PrivateModeTheme.module.css';
import styles from './ReaderView.module.css';

const REGISTRY_NAME = 'webx-private-annotations';
type Quote = Pick<Annotation, 'selectedText' | 'chapterId' | 'startOffset' | 'endOffset' | 'epubCfi'>;

function selectedQuote(stage: HTMLElement | null, chapterId: string, cfi?: string): Quote | undefined {
  if (!stage) return undefined;
  const documents = [stage.ownerDocument, ...Array.from(stage.querySelectorAll('iframe'), (frame) => frame.contentDocument)];
  for (const doc of documents) {
    const selection = doc?.getSelection();
    const text = selection?.toString().slice(0, 10_000);
    if (!selection?.rangeCount || !text?.trim()) continue;
    const range = selection.getRangeAt(0);
    if (doc === stage.ownerDocument && !stage.contains(range.commonAncestorContainer)) continue;
    const parent = range.startContainer.parentElement;
    const chapter = parent?.closest<HTMLElement>('[data-chapter-id]');
    const body = parent?.closest<HTMLElement>('[data-chapter-body]');
    let offset = 0;
    if (body && doc) {
      const prefix = doc.createRange();
      prefix.selectNodeContents(body);
      prefix.setEnd(range.startContainer, range.startOffset);
      offset = prefix.toString().length;
    }
    return { selectedText: text, chapterId: chapter?.dataset.chapterId || chapterId, startOffset: offset,
      endOffset: offset + text.length, epubCfi: (doc && privateEpubSelectionCfi(doc, range)) || cfi };
  }
}

export function ReaderAnnotations({ store, bookId, stage, chapterId, progress, onSelect, privateMode = false }: {
  store: NonNullable<ReaderData['annotations']>;
  bookId: string;
  stage: RefObject<HTMLElement | null>;
  chapterId: string;
  progress: Pick<ReadingProgress, 'epubCfi' | 'overallProgress'> | null;
  onSelect: (bookmark: Bookmark) => void;
  privateMode?: boolean;
}) {
  const [annotations, setAnnotations] = useState(store.initial);
  const [open, setOpen] = useState(false);
  const [quote, setQuote] = useState<Quote>();
  const [editing, setEditing] = useState<Annotation>();
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);

  useEffect(() => {
    const root = stage.current;
    if (!root || !globalThis.CSS?.highlights || typeof Highlight !== 'function') return;
    let frame = 0;
    function paint() {
      const ranges = Array.from(root!.querySelectorAll<HTMLElement>('[data-chapter-body]')).flatMap((body) => {
        const id = body.closest<HTMLElement>('[data-chapter-id]')?.dataset.chapterId;
        return annotations.filter((annotation) => annotation.chapterId === id && annotation.selectedText)
          .map((annotation) => findTextRange(body, annotation.selectedText)).filter((range) => range !== null);
      });
      CSS.highlights.set(REGISTRY_NAME, new Highlight(...ranges));
    }
    const observer = new MutationObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(paint);
    });
    observer.observe(root, { subtree: true, childList: true });
    paint();
    return () => { cancelAnimationFrame(frame); observer.disconnect(); CSS.highlights.delete(REGISTRY_NAME); };
  }, [annotations, stage]);

  function dismiss() { setOpen(false); setQuote(undefined); setEditing(undefined); setNote(''); setError(''); }

  async function save() {
    if ((!quote && !editing) || pending) return;
    setPending(true);
    const now = Date.now();
    const value: Annotation = editing ? { ...editing, note, updatedAt: now } : {
      ...quote!, id: generateId(), bookId, note, createdAt: now, updatedAt: now,
      highlightColor: 'yellow', contextBefore: '', contextAfter: '',
    };
    try {
      await store.save(value);
      setAnnotations((current) => [...current.filter(({ id }) => id !== value.id), value]);
      setQuote(undefined); setEditing(undefined); setNote(''); setError('');
    } catch { setError('Could not save this annotation.'); }
    finally { setPending(false); }
  }

  return <>
    <button type="button" title="Highlights and notes" aria-label="Highlights and notes" className={styles.iconBtn}
      onPointerDown={(event) => { if (event.button === 0) event.preventDefault(); }}
      onClick={() => { setQuote(selectedQuote(stage.current, chapterId, progress?.epubCfi)); setOpen(true); }}>
      <Highlighter size={18} />
    </button>
    <Modal isOpen={open} onClose={dismiss} className={theme.theme} title="Highlights and notes">
      <div className={styles.annotations}>
        {error && <p role="alert">{error}</p>}
        {(quote || editing) ? <>
          <blockquote>{(quote ?? editing)?.selectedText}</blockquote>
          <label>Note <textarea
            value={note}
            maxLength={10_000}
            autoComplete={privateMode ? 'off' : undefined}
            autoCorrect={privateMode ? 'off' : undefined}
            autoCapitalize={privateMode ? 'off' : undefined}
            spellCheck={privateMode ? false : undefined}
            onChange={(event) => setNote(event.target.value)}
          /></label>
          <Button variant="primary" loading={pending} onClick={() => void save()}>{editing ? 'Save note' : 'Save highlight'}</Button>
        </> : <p>Select text in the book, then open Highlights and notes to save it.</p>}
        {annotations.map((annotation) => <div key={annotation.id} className={styles.annotation}>
          <blockquote>{annotation.selectedText || 'Saved highlight'}</blockquote>
          {annotation.note && <p>{annotation.note}</p>}
          <div>
            <Button size="sm" onClick={() => {
              dismiss();
              onSelect({ ...annotation, position: progress?.overallProgress ?? 0, label: annotation.selectedText });
            }}>Go to location</Button>
            <Button size="sm" disabled={pending} onClick={() => { setQuote(undefined); setEditing(annotation); setNote(annotation.note); }}>Edit note</Button>
            <Button size="sm" disabled={pending} onClick={() => {
              setPending(true);
              void store.remove(annotation.id).then(() => setAnnotations((current) => current.filter(({ id }) => id !== annotation.id)))
                .catch(() => setError('Could not remove this annotation.')).finally(() => setPending(false));
            }}>Remove</Button>
          </div>
        </div>)}
      </div>
    </Modal>
  </>;
}
