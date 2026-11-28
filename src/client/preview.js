import { api } from './api.js';

export function recoverPreviewIntent(intent, { now = Date.now(), navigation = window.performance.getEntriesByType?.('navigation')[0]?.type } = {}) {
  return navigation === 'reload' && Number.isFinite(intent?.at) && now >= intent.at && now - intent.at < 30_000 ? intent : null;
}

export async function resumePreview(session, ui) {
  if (!session.previewRequested) return;
  if (session.dirty() || session.conflict) {
    session.previewRequested = null;
    session.persist();
    return;
  }
  try { await previewSession(session); }
  catch (error) { ui.say(`Preview could not open: ${error.message}`, 8000); }
}

export function previewUrl(href, enabled = true) {
  const url = new URL(href);
  if (enabled) url.searchParams.set('scribble-preview', '1');
  else url.searchParams.delete('scribble-preview');
  return url.href;
}

export function navigatePreview(session) {
  session.previewRequested = false;
  session.persist();
  try { window.sessionStorage.setItem('scribble:preview-scroll', JSON.stringify({ path: location.pathname, y: window.scrollY })); } catch { /* Preview still works without scroll recovery. */ }
  window.location.assign(previewUrl(window.location.href));
}

export async function previewSession(session, navigate = navigatePreview) {
  const intent = session.previewRequested = { at: Date.now() };
  if (!session.persist()) { session.previewRequested = false; return false; }
  const saved = await session.save();
  // A collection reload may have replaced this session. Its persisted intent
  // is resumed by editor.boot only if the saved document matches the draft.
  if (session.destroyed) return saved;
  if (session.previewRequested !== intent || session.isActive?.() === false) return false;
  if (!saved || session.dirty() || session.conflict) {
    session.previewRequested = false;
    session.persist();
    return false;
  }
  // Collection saves trigger Astro's own reload after its rendered content
  // is fresh. Keep the intent for resumePreview on that new page. Calling
  // refreshContent here can silently do nothing while config is reloading.
  if (session.awaitingReload) return 'waiting';
  try { await api.preview(); }
  catch (error) {
    if (session.destroyed) return false;
    session.previewRequested = false;
    session.persist();
    throw error;
  }
  if (session.destroyed) return true;
  if (session.previewRequested !== intent || session.isActive?.() === false) return false;
  navigate(session);
  return true;
}
