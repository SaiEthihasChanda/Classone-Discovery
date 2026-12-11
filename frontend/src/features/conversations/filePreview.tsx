/** The files on a mail: pictures, PDFs and text open here; everything can be downloaded. */
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useEscape } from '../../components/ui';
import { saveFile } from '../../lib/saveFile';
import { fileSize } from './mailExtras';

const kindOf = (name: string): 'image' | 'pdf' | 'text' | null => (/\.(png|jpe?g|gif|webp|bmp)$/i.test(name) ? 'image' : /\.pdf$/i.test(name) ? 'pdf' : /\.(txt|csv|log|md)$/i.test(name) ? 'text' : null);
/** Drawing more pages than this would weigh on a phone; the rest is in the download. */
const MAX_PAGES = 40;

export function FilePills({ files, load }: { files: Array<{ filename: string; size?: number }>; load: (index: number) => Promise<Blob> }) {
  const [getting, setGetting] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [shown, setShown] = useState<{ name: string; blob: Blob } | null>(null);
  if (!files.length) return null;
  const save = async (blob: Blob, name: string) => {
    try {
      await saveFile(blob, name.replace(/[\\/:*?"<>|]/g, '_'));
    } catch (e) {
      // Closing Android's share sheet is not a failure.
      if (!/cancel/i.test(e instanceof Error ? e.message : '')) setError(e instanceof Error ? e.message : 'Could not download the file');
    }
  };
  const open = async (index: number) => {
    const name = files[index]!.filename;
    setGetting(index);
    setError(null);
    try {
      const blob = await load(index);
      if (kindOf(name)) setShown({ name, blob });
      else await save(blob, name);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not get the file');
    } finally {
      setGetting(null);
    }
  };
  return (
    <>
      <div className="bubble-files">
        {files.map((a, i) => (
          <button key={i} className="file-pill" disabled={getting !== null} onClick={() => void open(i)} title={kindOf(a.filename) ? 'Open' : 'Download'}>
            📎 {a.filename} <span className="muted">{getting === i ? 'loading…' : fileSize(a.size)}</span>
          </button>
        ))}
      </div>
      {error && (
        <div className="composer-error" style={{ marginTop: 6 }}>
          {error}
        </div>
      )}
      {shown && <FilePreview {...shown} onSave={() => void save(shown.blob, shown.name)} onClose={() => setShown(null)} />}
    </>
  );
}

function FilePreview({ name, blob, onSave, onClose }: { name: string; blob: Blob; onSave: () => void; onClose: () => void }) {
  useEscape(onClose);
  const kind = kindOf(name);
  const [url, setUrl] = useState('');
  const [text, setText] = useState('');
  useEffect(() => {
    if (kind === 'text') void blob.slice(0, 500_000).text().then(setText);
    if (kind !== 'image') return;
    const u = URL.createObjectURL(blob);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [blob, kind]);
  // On the body: the cards it is opened from move, which would pin it to them.
  return createPortal(
    <div className="preview" role="dialog" aria-modal="true" aria-label={name}>
      <div className="preview-bar">
        <span className="preview-name">{name}</span>
        <button className="btn btn-sm" onClick={onSave}>
          Download
        </button>
        <button className="btn btn-sm" onClick={onClose} autoFocus>
          Close
        </button>
      </div>
      <div className="preview-body" onClick={(e) => e.target === e.currentTarget && onClose()}>
        {kind === 'image' && url && <img src={url} alt={name} />}
        {kind === 'text' && <pre>{text}</pre>}
        {kind === 'pdf' && <PdfPages blob={blob} />}
      </div>
    </div>,
    document.body,
  );
}

/** Drawn page by page: Android's WebView has no PDF viewer of its own. */
function PdfPages({ blob }: { blob: Blob }) {
  const box = useRef<HTMLDivElement>(null);
  const [note, setNote] = useState('Loading…');
  useEffect(() => {
    let alive = true;
    let close = () => {};
    void (async () => {
      const [pdfjs, worker] = await Promise.all([import('pdfjs-dist/legacy/build/pdf.mjs'), import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url')]);
      pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
      const task = pdfjs.getDocument({ data: await blob.arrayBuffer(), isEvalSupported: false });
      close = () => void task.destroy();
      const pdf = await task.promise;
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      for (let n = 1; n <= Math.min(pdf.numPages, MAX_PAGES) && alive; n++) {
        const page = await pdf.getPage(n);
        const width = Math.min(box.current?.clientWidth || 800, 900);
        const viewport = page.getViewport({ scale: (width * ratio) / page.getViewport({ scale: 1 }).width });
        const canvas = document.createElement('canvas');
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        await page.render({ canvasContext: canvas.getContext('2d')!, viewport }).promise;
        if (!alive) return;
        box.current?.append(canvas);
        setNote('');
      }
      if (alive && pdf.numPages > MAX_PAGES) setNote(`Showing the first ${MAX_PAGES} of ${pdf.numPages} pages. Download it to see the rest.`);
    })().catch((e: { name?: string }) => {
      if (alive) setNote(e?.name === 'PasswordException' ? 'This PDF needs a password. Download it to open it.' : 'This PDF could not be shown. Download it to open it.');
    });
    return () => {
      alive = false;
      close();
    };
  }, [blob]);
  return (
    <div className="pdf">
      <div ref={box} className="pdf-pages" />
      {note && <p className="preview-note">{note}</p>}
    </div>
  );
}
