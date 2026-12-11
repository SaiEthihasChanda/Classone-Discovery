/**
 * Keyboard shortcuts, Gmail's letters. They press the button that is on the page: a button says which one it
 * is with data-key, and a conversation or row that can be picked with j / k carries data-nav.
 */
import { useEffect } from 'react';

export const SHORTCUTS: Array<[string, string]> = [
  ['c', 'New message'],
  ['/', 'Search'],
  ['j / k', 'Next / previous'],
  ['Enter', 'Open it'],
  ['x', 'Select it (lists)'],
  ['r', 'Reply'],
  ['e', 'Archive'],
  ['#', 'Delete'],
  ['s', 'Star'],
  ['!', 'Spam (this conversation only)'],
  ['u', 'Back to the list'],
  ['Ctrl + Enter', 'Send'],
  ['?', 'This list'],
];

/** Anywhere on the page. */
const PAGE: Record<string, string> = { c: 'compose', u: 'back', '?': 'help' };
/** On the picked conversation only. */
const PICKED: Record<string, string> = { e: 'archive', '#': 'delete', s: 'star', r: 'reply', '!': 'spam', x: 'select', o: 'open', Enter: 'open' };

const press = (root: ParentNode | null | undefined, key: string): boolean => {
  const b = root?.querySelector<HTMLElement>(`[data-key="${key}"]:not(:disabled)`);
  b?.click();
  return Boolean(b);
};

export function useShortcuts(): void {
  useEffect(() => {
    let last: HTMLElement | null = null;
    const onKey = (e: KeyboardEvent) => {
      const at = e.target instanceof HTMLElement ? e.target : null;
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        if (press(at?.closest('.modal, .queue-card, .topic'), 'send')) e.preventDefault();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
      if (at?.isContentEditable || (at instanceof HTMLInputElement && at.type !== 'checkbox') || at instanceof HTMLTextAreaElement || at instanceof HTMLSelectElement) return;
      if (document.querySelector('.modal, .preview')) return;
      if (e.key === '/') {
        const search = document.querySelector<HTMLElement>('[data-key="search"]');
        search?.focus();
        if (search) e.preventDefault();
        return;
      }
      if (PAGE[e.key]) {
        if (press(document, PAGE[e.key]!)) e.preventDefault();
        return;
      }
      const all = [...document.querySelectorAll<HTMLElement>('.conv-page [data-nav]')];
      const now = at?.closest<HTMLElement>('[data-nav]') ?? (last && all.includes(last) ? last : null);
      if (e.key === 'j' || e.key === 'k') {
        const i = now ? all.indexOf(now) : -1;
        const next = all[e.key === 'j' ? i + 1 : Math.max(0, i - 1)];
        if (!next) return;
        last = next;
        next.focus({ preventScroll: true });
        next.scrollIntoView({ block: next.offsetHeight > window.innerHeight / 2 ? 'start' : 'nearest' });
        e.preventDefault();
        return;
      }
      const key = PICKED[e.key];
      if (!key) return;
      // Enter on a button already presses it.
      if (e.key === 'Enter' && at?.closest('button, a')) return;
      const one = now ?? (all.length === 1 ? all[0] : null);
      if (press(one, key)) e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}
