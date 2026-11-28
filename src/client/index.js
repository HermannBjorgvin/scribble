import { previewUrl } from './preview.js';
import { dockStyles, createPreviewToggle } from './dock.js';

// Dev-only entry. Astro's ClientRouter executes bundled scripts once;
// page-load and before-swap own the editor lifetime on subsequent visits.
export function routeSlug(route, pathname) {
  const pattern = route.replace(/\/$/, '').split('[slug]')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('([a-z0-9]+(?:-[a-z0-9]+)*)');
  return pathname.match(new RegExp(`^${pattern}/?$`))?.[1] ?? null;
}

let current = null;
let stop = () => undefined;
const checkpoint = () => current?.session.persist() !== false;
const reload = () => {
  if (checkpoint()) location.reload();
  else current?.ui?.say('The browser could not keep your draft. Save before reloading.', 8000);
};

export function start(config, { load = () => import('./editor.js'), loadHooks } = {}) {
  stop();
  const controller = new window.AbortController();
  const { signal } = controller;
  let generation = 0;
  let mountedArticle = null;
  let previewControls = null;
  const teardown = () => {
    generation++;
    previewControls?.remove();
    previewControls = null;
    current?.ui?.destroy();
    current?.session.destroy();
    current = null;
    mountedArticle = null;
    delete document.documentElement.dataset.hEditor;
    document.querySelector('.h-editor-failed')?.remove();
  };
  const mount = async () => {
    const slug = routeSlug(config.route, location.pathname);
    const article = slug && document.querySelector(config.body);
    if (article && article === mountedArticle) return current;
    teardown();
    if (!article) return null;
    mountedArticle = article;
    if (new URL(location.href).searchParams.get('scribble-preview') === '1') {
      previewControls = document.createElement('div');
      previewControls.className = 'h-preview-controls h-dock';
      const style = document.createElement('style');
      style.textContent = dockStyles;
      const toggle = createPreviewToggle({ native: Boolean(config.toolbar), checked: true, onChange: checkbox => {
        if (!checkbox.checked) location.assign(previewUrl(location.href, false));
      } });
      const save = document.createElement('button');
      save.type = 'button';
      save.className = 'h-save';
      save.textContent = 'Save';
      save.disabled = true;
      previewControls.append(style, toggle, save);
      document.body.append(previewControls);
      try {
        const saved = JSON.parse(window.sessionStorage.getItem('scribble:preview-scroll'));
        if (saved?.path === location.pathname && Number.isFinite(saved.y)) window.requestAnimationFrame(() => window.scrollTo(0, saved.y));
        window.sessionStorage.removeItem('scribble:preview-scroll');
      } catch { /* Scroll recovery is optional. */ }
      return null;
    }
    const turn = generation;
    try {
      const [{ boot }, hooks] = await Promise.all([load(), loadHooks?.()]);
      if (signal.aborted || turn !== generation) return null;
      const editor = await boot(config, slug, article, hooks, () => signal.aborted || turn !== generation);
      if (!editor) return null;
      if (signal.aborted || turn !== generation) { editor.ui?.destroy(); editor.session.destroy(); return null; }
      current = editor;
      return editor;
    } catch (error) {
      if (signal.aborted || turn !== generation) return null;
      console.error('[scribble]', error);
      document.body.append(Object.assign(document.createElement('div'), { className: 'h-editor-failed', textContent: `Scribble unavailable: ${error.message}` }));
      return null;
    }
  };
  window.addEventListener('beforeunload', (event) => {
    if (!checkpoint()) event.preventDefault();
  }, { signal });
  document.addEventListener('astro:before-preparation', (event) => {
    if (current) current.session.previewRequested = null;
    if (!checkpoint()) { event.preventDefault(); current?.ui?.say('Save before leaving: the browser could not keep this draft.', 8000); }
  }, { signal });
  document.addEventListener('astro:before-swap', teardown, { signal });
  document.addEventListener('astro:page-load', mount, { signal });
  stop = () => { controller.abort(); teardown(); };
  return mount();
}

if (import.meta.hot) {
  import.meta.hot.on('h-editor:source', async ({ slug, revision, own }) => {
    if (!current) return; // Astro's collection handles its own page refresh.
    const { session, ui } = current;
    if (session.slug !== slug) return;
    if (own && session.saving) await session.saving;
    if (!session.destroyed) session.external(revision).catch((error) => ui?.say(error.message, 6000));
  });
  import.meta.hot.on('h-editor:reload', reload);
  import.meta.hot.on('h-editor:agent', (event) => current?.ui?.onAgentEvent(event));
  import.meta.hot.on('vite:beforeFullReload', checkpoint);
  import.meta.hot.dispose(() => stop());
}
