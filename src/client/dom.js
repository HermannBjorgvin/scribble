// Tiny DOM helpers for the editor chrome.
export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'dataset') Object.assign(el.dataset, value);
    else if (key.startsWith('on')) el.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'text') el.textContent = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat()) if (child !== null && child !== undefined && child !== false) el.append(child);
  return el;
}

export const time = (iso) =>
  iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';

export const short = (id) => (id ? `${id.slice(0, 8)}…${id.slice(-4)}` : '');

// Places `el` (position: fixed) near a viewport rectangle, inside the viewport.
export function place(el, rect, { below = false, gap = 8, align = 'start' } = {}) {
  el.style.visibility = 'hidden';
  el.hidden = false;
  const { offsetWidth: width, offsetHeight: height } = el;
  let left = align === 'end' ? rect.right - width : rect.left;
  left = Math.max(8, Math.min(left, window.innerWidth - width - 8));
  let top = below || rect.top < height + gap + 8 ? rect.bottom + gap : rect.top - height - gap;
  top = Math.max(8, Math.min(top, window.innerHeight - height - 8));
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
  el.style.visibility = '';
}
