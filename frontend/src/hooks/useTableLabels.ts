import { useEffect } from 'react';

/**
 * On phones each table row is drawn as a card (styles.css), and every cell shows its column name
 * beside the value. Rather than repeat the header in every table's markup, this copies each
 * header's text onto the cells below it as data-label, for every table on the page, as they render.
 */
export function useTableLabels(): void {
  useEffect(() => {
    let queued = false;
    const label = () => {
      queued = false;
      for (const table of document.querySelectorAll('table')) {
        const heads = [...table.querySelectorAll('thead th')].map((th) => th.textContent?.trim() ?? '');
        if (!heads.length) continue;
        for (const row of table.querySelectorAll('tbody tr')) {
          [...row.children].forEach((cell, i) => {
            const h = heads[i] ?? '';
            if (cell.getAttribute('data-label') !== h) cell.setAttribute('data-label', h);
          });
        }
      }
    };
    const obs = new MutationObserver(() => {
      if (!queued) {
        queued = true;
        requestAnimationFrame(label);
      }
    });
    obs.observe(document.body, { childList: true, subtree: true });
    label();
    return () => obs.disconnect();
  }, []);
}
