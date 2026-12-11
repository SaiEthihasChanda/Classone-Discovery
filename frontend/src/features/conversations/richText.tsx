/** Formatted mail: the editor it is written in, and the sandboxed frame received mail is shown in. */
import { useEffect, useMemo, useRef, useState, type ClipboardEvent } from 'react';
import { useMail } from './mailContext';

export interface RichValue {
  html: string;
  /** The same without formatting. */
  text: string;
}
export const EMPTY: RichValue = { html: '', text: '' };

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const fromText = (text: string): RichValue => ({ text, html: escapeHtml(text).replace(/\n/g, '<br>') });

const SAFE_LINK = /^(https?:|mailto:|tel:)/i;
const KEEP = new Set(['B', 'STRONG', 'I', 'EM', 'U', 'A', 'UL', 'OL', 'LI', 'P', 'DIV', 'BR', 'H1', 'H2', 'H3', 'BLOCKQUOTE', 'TABLE', 'TBODY', 'THEAD', 'TR', 'TD', 'TH', 'IMG']);
/** A picture that is in the text itself (a signature's logo). */
const OWN_PICTURE = /^data:image\/(png|jpeg|gif|webp);base64,/;
const DROP = new Set(['SCRIPT', 'STYLE', 'HEAD', 'TITLE', 'META', 'LINK', 'IFRAME', 'OBJECT', 'SVG', 'TEMPLATE']);

/** Only plain formatting survives: what Word or a web page adds around pasted text is dropped. `pictures`: those in the text itself are kept. */
export function cleanHtml(html: string, pictures = false): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const walk = (el: Element) => {
    for (const child of [...el.children]) {
      const tag = child.tagName.toUpperCase();
      if (DROP.has(tag)) {
        child.remove();
        continue;
      }
      walk(child);
      if (!KEEP.has(tag)) {
        child.replaceWith(...child.childNodes);
        continue;
      }
      const href = child.getAttribute('href');
      const src = child.getAttribute('src');
      if (tag === 'IMG' && !(pictures && src && OWN_PICTURE.test(src))) {
        child.remove();
        continue;
      }
      for (const a of [...child.attributes]) child.removeAttribute(a.name);
      if (tag === 'A' && href && SAFE_LINK.test(href)) child.setAttribute('href', href);
      if (tag === 'IMG') child.setAttribute('src', src!);
    }
  };
  walk(doc.body);
  for (const c of [...doc.body.childNodes]) if (c.nodeType === Node.COMMENT_NODE) c.remove();
  return doc.body.innerHTML;
}

/** What to send: the HTML only when something is actually formatted. */
export function formatted(v: RichValue): { html?: string } {
  return /<(b|strong|i|em|u|a|ul|ol|h[1-3]|blockquote|table)\b/i.test(v.html) ? { html: cleanHtml(v.html) } : {};
}

/** A picture made small enough to go under every mail. */
async function smallPicture(file: Blob): Promise<string> {
  const image = await createImageBitmap(file);
  for (let width = Math.min(400, image.width); ; width = Math.round(width * 0.75)) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = Math.max(1, Math.round((image.height * width) / image.width));
    canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height);
    const url = canvas.toDataURL('image/png');
    if (url.length < 140_000 || width < 80) return url;
  }
}

/** `images`: pictures can be put in (a signature's logo). `plain`: without the saved replies menu. */
export function RichEditor({ value, onChange, placeholder, autoFocus, rows = 4, images, plain }: { value: RichValue; onChange: (v: RichValue) => void; placeholder?: string; autoFocus?: boolean; rows?: number; images?: boolean; plain?: boolean }) {
  const { replies, saveReplies } = useMail();
  const ref = useRef<HTMLDivElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  /** Where the cursor was when something else (a menu, a file window) took over. */
  const caret = useRef<Range | null>(null);
  const shown = useRef<string | null>(null);

  // Set from outside (an AI draft, a saved one): shown. Typed here: already shown.
  useEffect(() => {
    if (!ref.current || shown.current === value.html) return;
    ref.current.innerHTML = cleanHtml(value.html, images);
    shown.current = value.html;
  }, [value.html, images]);
  useEffect(() => {
    if (autoFocus) ref.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const emit = () => {
    const el = ref.current;
    if (!el) return;
    const text = el.innerText.replace(/ /g, ' ').replace(/\n{3,}/g, '\n\n');
    const next = text.trim() || el.querySelector('img') ? { html: el.innerHTML, text } : EMPTY;
    shown.current = next.html;
    onChange(next);
  };
  const run = (command: string, arg?: string) => {
    const selection = window.getSelection();
    ref.current?.focus();
    if (caret.current && !ref.current?.contains(selection?.anchorNode ?? null)) {
      selection?.removeAllRanges();
      selection?.addRange(caret.current);
    }
    document.execCommand(command, false, arg);
    emit();
  };
  const keepCaret = () => {
    const s = window.getSelection();
    if (s?.rangeCount && ref.current?.contains(s.anchorNode)) caret.current = s.getRangeAt(0).cloneRange();
  };
  const addPicture = async (file?: File) => {
    if (!file?.type.startsWith('image/')) return;
    const url = await smallPicture(file).catch(() => null);
    if (url) run('insertHTML', `<img src="${url}">`);
    else window.alert('This picture could not be read.');
  };
  const useSaved = async (pick: string) => {
    const r = replies[Number(pick)];
    if (r) return run('insertHTML', cleanHtml(r.html) || fromText(r.text).html);
    const name = window.prompt('Name for this saved reply')?.trim();
    if (!name) return;
    const mine = { name: name.slice(0, 80), html: cleanHtml(value.html), text: value.text.trim() };
    await saveReplies([...replies.filter((x) => x.name !== mine.name), mine]).catch((e) => window.alert(e instanceof Error ? e.message : 'Could not save'));
  };
  const link = () => {
    const raw = window.prompt('Link address');
    if (!raw?.trim()) return;
    const url = SAFE_LINK.test(raw.trim()) ? raw.trim() : `https://${raw.trim()}`;
    if (window.getSelection()?.isCollapsed) run('insertHTML', `<a href="${escapeHtml(url).replace(/"/g, '&quot;')}">${escapeHtml(url)}</a>`);
    else run('createLink', url);
  };
  const paste = (e: ClipboardEvent) => {
    if (images && e.clipboardData.files.length && !e.clipboardData.types.includes('text/plain')) {
      e.preventDefault();
      void addPicture(e.clipboardData.files[0]);
      return;
    }
    const html = e.clipboardData.getData('text/html');
    const text = e.clipboardData.getData('text/plain');
    if (!html && !text) return; // files: the drop zone attaches them
    e.preventDefault();
    run('insertHTML', html ? cleanHtml(html) : escapeHtml(text).replace(/\n/g, '<br>'));
  };
  const TOOLS: Array<[string, string, () => void]> = [
    ['B', 'Bold', () => run('bold')],
    ['I', 'Italic', () => run('italic')],
    ['U', 'Underline', () => run('underline')],
    ['•', 'Bulleted list', () => run('insertUnorderedList')],
    ['1.', 'Numbered list', () => run('insertOrderedList')],
    ['🔗', 'Link', link],
    ...(images ? [['🖼', 'Picture', () => picker.current?.click()] as [string, string, () => void]] : []),
    ['⌫', 'Remove formatting', () => run('removeFormat')],
  ];
  return (
    <div className="rich">
      <div className="rich-tools" role="toolbar" aria-label="Formatting">
        {TOOLS.map(([label, title, fn]) => (
          <button key={title} type="button" title={title} aria-label={title} onMouseDown={(e) => e.preventDefault()} onClick={fn}>
            {label}
          </button>
        ))}
        {!plain && (
          <select className="rich-saved" value="" aria-label="Saved replies" title="Saved replies" onChange={(e) => void useSaved(e.target.value)}>
            <option value="" disabled>
              Saved replies
            </option>
            {replies.map((r, i) => (
              <option key={r.name} value={i}>
                {r.name}
              </option>
            ))}
            <option value="save" disabled={!value.text.trim()}>
              Save what I wrote…
            </option>
          </select>
        )}
        {images && (
          <input
            ref={picker}
            type="file"
            accept="image/*"
            hidden
            onChange={(e) => {
              void addPicture(e.target.files?.[0]);
              e.target.value = '';
            }}
          />
        )}
      </div>
      <div
        ref={ref}
        className={`rich-body${value.text.trim() || value.html.includes('<img') ? '' : ' empty'}`}
        onBlur={keepCaret}
        style={{ minHeight: `${rows * 1.55}em` }}
        contentEditable
        suppressContentEditableWarning
        role="textbox"
        aria-multiline="true"
        aria-label={placeholder ?? 'Message'}
        data-placeholder={placeholder}
        onInput={emit}
        onPaste={paste}
      />
    </div>
  );
}

// --- Reading -------------------------------------------------------------------------------------------

/** Plain text with its web addresses clickable. */
export function Linked({ text }: { text: string }) {
  return (
    <>
      {text.split(/(https?:\/\/[^\s<>()[\]]*[^\s<>()[\].,;:!?'"])/).map((part, i) =>
        i % 2 ? (
          <a key={i} href={part} target="_blank" rel="noopener noreferrer">
            {part}
          </a>
        ) : (
          part
        ),
      )}
    </>
  );
}

/** Messages already read from Gmail this session. */
const cache = new Map<string, string | null>();

interface Prepared {
  srcdoc: string;
  /** Anything plain text would lose. */
  rich: boolean;
  quoted: boolean;
  /** Pictures on other servers: loading them tells the sender the mail was opened, so it is asked first. */
  remote: number;
}

function prepare(html: string, showQuoted: boolean, pictures: boolean): Prepared {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('script, iframe, frame, object, embed, svg, math, link, meta, base, template, noscript, audio, video, input, button, textarea, select').forEach((e) => e.remove());
  for (const el of doc.querySelectorAll('[href], [action]')) {
    if (!SAFE_LINK.test(el.getAttribute('href') ?? '')) el.removeAttribute('href');
    el.removeAttribute('action');
    el.setAttribute('target', '_blank');
    el.setAttribute('rel', 'noopener noreferrer');
  }
  let quoted = false;
  if (!showQuoted) {
    for (const q of doc.querySelectorAll('.gmail_quote, blockquote[type="cite"], #divRplyFwdMsg, .moz-cite-prefix')) {
      // A forwarded mail is the message itself, not the history under it.
      if (/forwarded message/i.test(q.textContent ?? '') || (doc.body.textContent ?? '').trim() === (q.textContent ?? '').trim()) continue;
      q.remove();
      quoted = true;
    }
  }
  let remote = 0;
  for (const img of doc.querySelectorAll('img')) {
    img.removeAttribute('srcset');
    if (/^data:/i.test(img.getAttribute('src') ?? '') || pictures) continue;
    // One-pixel pictures only track; they are not worth offering.
    if (!['0', '1'].includes(img.getAttribute('width') ?? '') && !['0', '1'].includes(img.getAttribute('height') ?? '')) remote += 1;
    img.remove();
  }
  const rich = remote > 0 || Boolean(doc.body.querySelector('table, img, ul, ol, b, strong, i, em, u, a[href], h1, h2, h3, h4'));
  const styles = [...doc.querySelectorAll('style')].map((s) => s.textContent?.replace(/<\/style/gi, '') ?? '').join('\n');
  doc.querySelectorAll('style').forEach((s) => s.remove());
  const srcdoc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:${pictures ? ' https: http:' : ''}"><meta name="referrer" content="no-referrer"><base target="_blank"><style>html{overflow-x:auto}body{margin:0;font:14px/1.55 system-ui,-apple-system,Segoe UI,sans-serif;color:#1f2937;overflow-wrap:anywhere}img{max-width:100%;height:auto}pre{white-space:pre-wrap}</style><style>${styles}</style><style>html,body{height:auto!important;min-height:0!important}html{overflow-y:hidden!important}body{display:flow-root!important}</style></head><body>${doc.body.innerHTML}</body></html>`;
  return { srcdoc, rich, quoted, remote };
}

/** One message: formatted as it was sent when it has formatting, else its text. `load` gets its HTML. */
export function MailBody({ id, text, load }: { id: string; text: string; load: () => Promise<string | null> }) {
  const [html, setHtml] = useState<string | null>(cache.get(id) ?? null);
  const [open, setOpen] = useState(false);
  const [showQuoted, setShowQuoted] = useState(false);
  const [pictures, setPictures] = useState(false);
  const [height, setHeight] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const frameWatch = useRef<ResizeObserver | null>(null);

  // Read from Gmail when it first scrolls into view.
  useEffect(() => {
    const el = box.current;
    if (!el || cache.has(id)) return;
    let alive = true;
    const io = new IntersectionObserver((seen) => {
      if (!seen.some((e) => e.isIntersecting)) return;
      io.disconnect();
      load()
        .then((r) => {
          if (cache.size > 300) cache.clear();
          cache.set(id, r);
          if (alive) setHtml(r);
        })
        .catch(() => {}); // the text is already there
    });
    io.observe(el);
    return () => {
      alive = false;
      io.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  useEffect(() => () => frameWatch.current?.disconnect(), []);

  const ready = useMemo(() => (html ? prepare(html, showQuoted, pictures) : null), [html, showQuoted, pictures]);
  const framed = ready?.rich ? ready : null;
  const long = framed ? height > 460 : text.length > 360;

  return (
    <div ref={box}>
      {framed ? (
        <div className={`mail-frame${long && !open ? ' clamped' : ''}`}>
          {/* No scripts run in it (the sandbox leaves them out); same-origin only lets its height be measured. */}
          <iframe
            title="Message"
            sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
            srcDoc={framed.srcdoc}
            style={{ height: height || 120 }}
            onLoad={(e) => {
              const body = e.currentTarget.contentDocument?.body;
              frameWatch.current?.disconnect();
              if (!body) return;
              const measure = () => setHeight(Math.ceil(Math.min(body.offsetHeight + (body.scrollWidth > body.clientWidth ? 18 : 0), 20_000)));
              frameWatch.current = new ResizeObserver(measure);
              frameWatch.current.observe(body);
              measure();
            }}
          />
        </div>
      ) : (
        <div className={`tl-body${long && !open ? ' clamped' : ''}`}>
          <Linked text={text} />
        </div>
      )}
      <div className="row mail-more" style={{ gap: 12, flexWrap: 'wrap' }}>
        {long && (
          <button className="link-btn small" onClick={() => setOpen(!open)}>
            {open ? 'Show less' : 'Show all'}
          </button>
        )}
        {framed && framed.remote > 0 && (
          <button className="link-btn small" onClick={() => setPictures(true)} title="Loading pictures can tell the sender you opened the mail">
            Show pictures
          </button>
        )}
        {framed && (framed.quoted || showQuoted) && (
          <button className="link-btn small" onClick={() => setShowQuoted(!showQuoted)}>
            {showQuoted ? 'Hide quoted text' : 'Show quoted text'}
          </button>
        )}
      </div>
    </div>
  );
}
