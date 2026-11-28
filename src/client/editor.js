// The editor itself: loaded by index.js only on a page that matches the post
// route and has the configured body element.
import { api } from './api.js';
import { createSession } from './session.js';
import { createUI } from './ui.js';
import { resumePreview } from './preview.js';
import './editor.css';

export async function boot(config, slug, article, hooks = {}, cancelled = () => false) {
  await api.session();
  const model = await api.post(slug);
  if (cancelled() || !article.isConnected) return null;
  document.documentElement.dataset.hEditor = 'on';
  let ui = null;
  const session = createSession({
    slug,
    model,
    article,
    labels: config.labels,
    hooks,
    reloadAfterSave: config.reloadAfterSave,
    fields: config.fields.map((field) => ({ ...field, element: document.querySelector(field.selector) })),
    onExternalPaste: (range) => ui?.externalPaste(range),
    onBlocked: (message) => ui?.say(message),
  });
  session.isActive = () => !cancelled() && article.isConnected;
  let recovered, recoveryError;
  try { recovered = await session.recoverSend(); }
  catch (error) { recoveryError = error; }
  if (cancelled() || !article.isConnected) { session.destroy(); return null; }
  ui = createUI({ session, slug, labels: config.labels, toolbar: config.toolbar });
  if (recovered?.reviewRequired) ui.say(recovered.message, 10000);
  if (recoveryError) ui.say(`Could not check the previous Send: ${recoveryError.message}. Your instruction is kept.`, 10000);
  await resumePreview(session, ui);
  requestAnimationFrame(() => { if (!session.destroyed) session.resumeView?.(); });
  return { session, ui };
}
