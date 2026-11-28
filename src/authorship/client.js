// Optional published-reader behavior, independent of Scribble's local editor.
const mounted = new WeakSet();
let serial = 0;
const selector = '[data-provenance-kind]:not([data-provenance-kind="human"])';
const blockSelector = 'p,li,h1,h2,h3,h4,h5,h6,blockquote,pre,figure';

export function initAuthorship(root = document) {
  const cleanups = [];
  for (const control of root.querySelectorAll('[data-scribble-control]')) {
    if (mounted.has(control)) continue;
    let article;
    try { article = document.querySelector(control.dataset.target); } catch { continue; }
    const input = control.querySelector('input[type=checkbox]');
    if (!article || !input) continue;
    mounted.add(control);
    const controller = new AbortController();
    const { signal } = controller;
    article.dataset.scribbleAuthorship = '';
    const tip = document.createElement('div');
    tip.className = 'scribble-authorship-tooltip';
    tip.id = `scribble-authorship-tip-${++serial}`;
    tip.setAttribute('role', 'tooltip');
    tip.hidden = true;
    document.body.append(tip);
    let timer, inspected, context;
    const restoreDescription = new Map();
    const focusable = new Map();
    const annotations = [...article.querySelectorAll(selector)];
    const titles = new Map(annotations.filter(node => node.hasAttribute('title')).map(node => [node, node.getAttribute('title')]));
    titles.forEach((_, node) => node.removeAttribute('title'));
    const hide = () => {
      clearTimeout(timer);
      inspected?.classList.remove('scribble-inspected');
      context?.classList.remove('scribble-authorship-context');
      for (const [node, value] of restoreDescription) {
        if (value === null) node.removeAttribute('aria-describedby');
        else node.setAttribute('aria-describedby', value);
      }
      restoreDescription.clear();
      inspected = context = null;
      tip.hidden = true;
    };
    const show = (node, wholeBlock = false) => {
      hide();
      if (!node?.isConnected) return;
      const details = wholeBlock
        ? [...new Set([...node.querySelectorAll(selector), ...(node.matches(selector) ? [node] : [])].map(n => n.dataset.provenance).filter(Boolean))].join('\n')
        : node.dataset.provenance;
      if (!details) return;
      inspected = node;
      context = node.closest(blockSelector);
      inspected.classList.add('scribble-inspected');
      context?.classList.add('scribble-authorship-context');
      tip.textContent = details;
      tip.hidden = false;
      restoreDescription.set(node, node.getAttribute('aria-describedby'));
      node.setAttribute('aria-describedby', [node.getAttribute('aria-describedby'), tip.id].filter(Boolean).join(' '));
      const box = node.getBoundingClientRect();
      tip.style.left = `${Math.max(8, Math.min(box.left, window.innerWidth - tip.offsetWidth - 8))}px`;
      tip.style.top = `${Math.max(8, Math.min(box.bottom + 8, window.innerHeight - tip.offsetHeight - 8))}px`;
    };
    const update = () => {
      article.dataset.showAuthorship = String(input.checked);
      for (const node of annotations) {
        const block = node.closest(blockSelector) || node;
        if (!focusable.has(block)) focusable.set(block, block.getAttribute('tabindex'));
      }
      for (const [node, original] of focusable) {
        if (input.checked && original === null && !node.matches('a,button,input,select,textarea')) {
          node.tabIndex = 0;
          node.dataset.scribbleInspectable = '';
        } else if (!input.checked) {
          if (original === null) node.removeAttribute('tabindex');
          else node.setAttribute('tabindex', original);
          delete node.dataset.scribbleInspectable;
        }
      }
      hide();
    };
    input.addEventListener('change', update, { signal });
    control.querySelector('[data-scribble-toggle]')?.removeAttribute('hidden');
    article.addEventListener('pointerover', event => {
      const node = event.target.closest?.(selector);
      if (!node || !article.contains(node)) return;
      clearTimeout(timer);
      timer = setTimeout(() => show(node), 550);
    }, { signal });
    article.addEventListener('pointerout', event => {
      if (!event.target.contains?.(event.relatedTarget)) hide();
    }, { signal });
    article.addEventListener('focusin', event => {
      if (event.target.matches('[data-scribble-inspectable]')) show(event.target, true);
    }, { signal });
    article.addEventListener('focusout', hide, { signal });
    article.addEventListener('pointerup', event => {
      const node = event.target.closest?.(selector);
      if (event.pointerType !== 'mouse' && node && article.contains(node)) show(node);
    }, { signal });
    document.addEventListener('keydown', event => { if (event.key === 'Escape') hide(); }, { signal });
    window.addEventListener('scroll', hide, { signal, passive: true });
    const cleanup = () => {
      hide(); controller.abort(); tip.remove(); mounted.delete(control);
      input.checked = false; update();
      titles.forEach((title, node) => node.setAttribute('title', title));
    };
    document.addEventListener('astro:before-swap', cleanup, { once: true, signal });
    cleanups.push(cleanup);
    update();
  }
  return () => cleanups.forEach(cleanup => cleanup());
}
