// One editing session for a post page: the body editor mounted on the
// existing article, field editors on configured frontmatter fields, local drafts with
// revision checks, in-place refresh after external changes, and the pending
// agent requests anchored in the document.
import { Editor, Extension } from '@tiptap/core';
import { Fragment, Slice } from '@tiptap/pm/model';
import { closeHistory } from '@tiptap/pm/history';
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { UndoRedo, Gapcursor, Dropcursor } from '@tiptap/extensions';
import { bodyExtensions, fieldExtensions } from '../schema.mjs';
import { Provenance, PRESERVE, RICH_CHANGE } from './provenance.js';
import { api, ApiError } from './api.js';
import { recoveryDocument } from './document.js';
import { recoverPreviewIntent } from './preview.js';



// Title and cover caption are stored with a single authorship value.
function mixedAuthorship(doc) {
  const kinds = new Set();
  doc.descendants((node) => {
    const mark = node.marks.find((m) => m.type.name === 'authorship');
    if (node.isText && mark) kinds.add(`${mark.attrs.kind}|${mark.attrs.kind === 'human' ? '' : mark.attrs.model}`);
  });
  return kinds.size > 1;
}

// --- rendered artifacts ---------------------------------------------------------

// Rendered blocks on the page, keyed by source id, from the dev-only
// `<!--h-src:ID-->` markers. Adopting them keeps Mermaid renders and iframes.
function collectRendered(container) {
  const found = new Map();
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_COMMENT);
  const starts = [];
  while (walker.nextNode()) if (walker.currentNode.data.startsWith('h-src:')) starts.push(walker.currentNode);
  for (const start of starts) {
    const elements = [];
    for (let n = start.nextSibling; n && !(n.nodeType === 8 && n.data === '/h-src'); n = n.nextSibling)
      if (n.nodeType === 1) elements.push(n);
    const id = start.data.slice(6);
    if (!found.has(id)) found.set(id, []);
    found.get(id).push(elements);
  }
  return found;
}

function richView(session) {
  return ({ node }) => {
    const { srcId, kind } = node.attrs;
    const spare = session.rendered.get(srcId)?.shift();
    let dom;
    if (spare && spare.length === 1) dom = spare[0];
    else {
      const info = session.model.rich[srcId];
      const template = document.createElement('template');
      template.innerHTML = info?.html || '';
      const elements = [...template.content.children];
      if (kind === 'comment' || !elements.length) {
        dom = Object.assign(document.createElement('div'), { className: 'editor-comment', textContent: info?.label || 'Source block' });
        const comment = [...template.content.childNodes].find((n) => n.nodeType === 8);
        if (comment) dom.title = comment.data.trim();
      }
      else if (elements.length === 1) dom = elements[0];
      else {
        dom = document.createElement('div');
        dom.className = 'editor-rich-group';
        dom.append(...(spare?.length ? spare : elements));
      }

    }
    dom.classList.add('editor-rich');
    dom.setAttribute('contenteditable', 'false');
    dom.dataset.richBlock = srcId;
    dom.dataset.richKind = kind;
    const cleanup = session.hooks.mountRichBlock?.({ element: dom, kind, adopted: Boolean(spare) });
    return {
      dom,
      // Controls inside artifacts (Replay, links, iframes) keep working.
      stopEvent: (event) => Boolean(event.target.closest?.('button, a, input, select, textarea, iframe, summary, label')),
      ignoreMutation: () => true,
      selectNode: () => {
        dom.classList.add('is-selected');
        session.emit('rich', { srcId, dom, node });
      },
      deselectNode: () => {
        dom.classList.remove('is-selected');
        session.emit('rich', null);
      },
      update: (next) => next.type.name === 'richBlock' && next.attrs.srcId === srcId,
      destroy: () => {
        cleanup?.();
        if (!session.rendered.has(srcId)) session.rendered.set(srcId, []);
        session.rendered.get(srcId).push([dom]);
      },
    };
  };
}

// --- pending requests ----------------------------------------------------------

export const pendingKey = new PluginKey('h-pending');
const Pending = Extension.create({
  name: 'pending',
  addProseMirrorPlugins: () => [
    new Plugin({
      key: pendingKey,
      state: {
        init: () => DecorationSet.empty,
        apply(tr, set) {
          set = set.map(tr.mapping, tr.doc);
          const meta = tr.getMeta(pendingKey);
          if (meta?.remove) {
            const ids = Array.isArray(meta.remove) ? meta.remove : [meta.remove];
            set = set.remove(set.find(undefined, undefined, (spec) => ids.includes(spec.id)));
          }
          if (meta?.widget) {
            const { id, pos, dom } = meta.widget;
            set = set.remove(set.find(undefined, undefined, (spec) => spec.id === id));
            set = set.add(tr.doc, [Decoration.widget(pos, dom, { id, key: id, side: 1, stopEvent: () => true, ignoreSelection: true })]);
          }
          if (meta?.add) {
            const { id, from, to } = meta.add;
            const deco =
              to > from
                ? Decoration.inline(from, to, { class: meta.add.className || 'h-pending', 'data-request': id }, { id, inclusiveStart: false, inclusiveEnd: false })
                : Decoration.widget(from, () => Object.assign(document.createElement('span'), { className: 'h-pending-point', title: 'Waiting for the agent' }), { id, side: 1 });
            set = set.add(tr.doc, [deco]);
          }

          return set;
        },
      },
      props: { decorations: (state) => pendingKey.getState(state) },
    }),
  ],
});

export function pendingRange(editor, id) {
  const found = pendingKey.getState(editor.state)?.find(undefined, undefined, (spec) => spec.id === id) || [];
  if (!found.length) return null;
  return { from: Math.min(...found.map((d) => d.from)), to: Math.max(...found.map((d) => d.to)) };
}

// Text with positions, for re-finding a quoted target after a reload.
export function findQuote(doc, { prefix = '', exact = '', suffix = '' } = {}) {
  let text = '';
  const positions = [];
  const push = (char, pos) => {
    text += char;
    positions.push(pos);
  };
  doc.descendants((node, pos) => {
    if (node.isText) for (let i = 0; i < node.text.length; i++) push(node.text[i], pos + i);
    else if (node.type.name === 'softBreak' || node.type.name === 'hardBreak') push(' ', pos);
    else if (node.isBlock && text && !text.endsWith('\n')) push('\n', pos);
  });
  const locate = (needle, offset) => {
    const first = text.indexOf(needle);
    if (first < 0 || text.indexOf(needle, first + 1) >= 0) return null;
    return first + offset;
  };
  let start = exact ? locate(prefix.slice(-40) + exact + suffix.slice(0, 40), prefix.slice(-40).length) : null;
  if (start === null && exact) start = locate(exact, 0);
  if (start === null && !exact) start = locate(prefix.slice(-60) + suffix.slice(0, 60), prefix.slice(-60).length);
  if (start === null) return null;
  const from = positions[start] ?? doc.content.size;
  const to = exact ? positions[start + exact.length - 1] + 1 : from;
  return { from, to };
}

// --- session -----------------------------------------------------------------

// `fields`: [{ name, format: 'plain' | 'inline', label, element }].
export function createSession({ slug, model, article, fields = [], labels, hooks = {}, reloadAfterSave = false, onExternalPaste, onBlocked }) {
  const formats = Object.fromEntries(fields.map((field) => [field.name, field.format]));
  const listeners = new Map();
  const session = {
    slug,
    hooks,
    model,
    base: model.revision,
    known: new Set([model.revision]),
    rendered: collectRendered(article),
    version: 0,
    savedVersion: 0,
    saving: null,
    status: { state: 'saved', at: null, message: '' },
    dirtyFields: new Set(),
    fields: {},
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
    },
    emit(event, value) {
      listeners.get(event)?.forEach((fn) => fn(value));
    },
  };
  const setStatus = (state, message = '') => {
    session.status = { state, message, at: new Date().toISOString() };
    session.emit('status', session.status);
  };
  const changed = (field) => {
    session.version++;
    if (field) session.dirtyFields.add(field);
    else session.bodyDirty = true;
    if (session.status.state !== 'conflict') setStatus('unsaved');
    session.persist?.();
  };
  const common = (onEnter) => [
    UndoRedo.configure({ depth: 200 }),
    Provenance.configure({ onExternalPaste, onBlocked }),
    Extension.create({
      name: 'saveKeys',
      addKeyboardShortcuts: () => ({
        'Mod-s': () => {
          session.save({ now: true });
          return true;
        },
        ...(onEnter ? { Enter: onEnter, 'Shift-Enter': onEnter } : {}),
      }),
    }),
  ];
  const editorOptions = {
    enableInputRules: false,
    enablePasteRules: false,
    injectCSS: true,
  };

  hooks.prepare?.({ article, fields });
  session.body = new Editor({
    ...editorOptions,
    element: { mount: article },
    extensions: [
      ...bodyExtensions({ richView: richView(session), labels }),
      ...common(),
      Gapcursor,
      Dropcursor.configure({ color: 'currentColor', width: 1 }),
      Pending,
    ],
    content: model.doc,
    editorProps: { attributes: { 'aria-label': 'Post body (editable)', spellcheck: 'true' } },
    onUpdate: ({ transaction }) => {
      if (!transaction.getMeta('h-external')) changed(null);
    },
  });
  session.editors = [session.body];

  for (const { name: field, element, label = field } of fields) {
    const content = model.fields[field];
    if (!element || !content) continue;
    const editor = new Editor({
      ...editorOptions,
      element: { mount: element },
      extensions: [...fieldExtensions({ formatting: formats[field] === 'inline', labels }), ...common(() => true)],
      content,
      editorProps: { attributes: { 'aria-label': `Post ${label} (editable)`, spellcheck: 'true' } },
      onUpdate: ({ transaction }) => {
        if (!transaction.getMeta('h-external')) changed(field);
      },
    });
    editor.field = field;
    editor.fieldLabel = label;
    session.fields[field] = editor;
    session.editors.push(editor);
  }
  session.dirty = () => session.version !== session.savedVersion;

  // Explicit saves are serialized; a save that finds the file changed on
  // disk is merged by the server or refused as a conflict.
  // The save request for the current editor state, or null when only fields
  // with mixed authorship (which cannot be written) are dirty.
  const prepare = (force) => {
    const fields = {};
    const held = [];
    for (const field of session.dirtyFields) {
      if (formats[field] !== 'inline' && mixedAuthorship(session.fields[field].state.doc)) held.push(field);
      else fields[field] = session.fields[field].getJSON();
    }
    session.held = held;
    if (!Object.keys(fields).length && !session.bodyDirty && !force) return { body: null, held };
    return { body: { slug, baseRevision: session.base, doc: session.bodyDirty || force ? session.body.getJSON() : null, fields, force }, held };
  };
  // Drafts are tab-local. Only an explicit Save (or Save & send) writes Markdown.
  // Keep the submitted snapshot until the reply: Astro may reload the page first.
  const draftKey = `scribble:draft:v1:${model.path}`;
  const snapshot = () => ({ doc: session.body.getJSON(), fields: Object.fromEntries(Object.entries(session.fields).map(([name, editor]) => [name, editor.getJSON()])) });
  const same = (a, b) => {
    if (!a || !b) return a === b;
    try { return session.body.schema.nodeFromJSON(recoveryDocument(a)).eq(session.body.schema.nodeFromJSON(recoveryDocument(b))); } catch { return false; }
  };
  const matches = (state, current) => state && same(state.doc, current.doc) && Object.entries(state.fields).every(([name, doc]) => same(doc, current.fields[name]));
  let restoring = false;
  session.persist = () => {
    if (restoring || session.destroyed) return true;
    const focused = session.editors.find((editor) => editor.isFocused) || session.lastActive || session.body;
    const { from, to } = focused.state.selection;
    try {
      window.sessionStorage.setItem(draftKey, JSON.stringify({
        v: 1, base: session.base, model: session.model, ...snapshot(),
        dirty: session.dirty(), bodyDirty: Boolean(session.bodyDirty), dirtyFields: [...session.dirtyFields],
        submitted: session.submitted, prompt: session.prompt || null, panelInstruction: session.panelInstruction || '', previewRequested: session.previewRequested || null,
        caret: { field: focused.field || null, from, to, focused: focused.isFocused },
        scroll: { x: window.scrollX, y: window.scrollY },
      }));
      session.draftError = null;
      return true;
    } catch {
      if (!session.dirty() && !session.prompt?.instruction && !session.panelInstruction) { session.draftError = null; return true; }
      session.draftError = 'The browser could not keep this draft. Save before leaving the page.';
      session.emit('draft-error', session.draftError);
      return false;
    }
  };
  session.flush = session.persist;
  for (const editor of session.editors) {
    editor.on('focus', () => { session.lastActive = editor; });
  }

  session.restore = () => {
    let draft;
    try { draft = JSON.parse(window.sessionStorage.getItem(draftKey)); } catch { return; }
    if (!draft || draft.v !== 1) return;
    restoring = true;
    try {
      // Validate the entire checkpoint before changing any editor.
      const doc = session.body.schema.nodeFromJSON(draft.doc);
      doc.check();
      const fieldDocs = Object.fromEntries(Object.entries(draft.fields).filter(([name]) => session.fields[name]).map(([name, json]) => {
        const node = session.fields[name].schema.nodeFromJSON(json); node.check(); return [name, node];
      }));
      if (draft.dirty && !matches(draft, model)) {
        session.model = { ...model, rich: { ...draft.model.rich, ...model.rich } };
        session.base = matches(draft.submitted, model) ? model.revision : draft.base;
        const replace = (editor, next) => editor.view.dispatch(editor.state.tr.replaceWith(0, editor.state.doc.content.size, next.content).setMeta(RICH_CHANGE, true).setMeta(PRESERVE, true).setMeta('h-external', true).setMeta('addToHistory', false));
        replace(session.body, doc);
        for (const [name, next] of Object.entries(fieldDocs)) replace(session.fields[name], next);
        session.version++;
        session.bodyDirty = draft.bodyDirty;
        session.dirtyFields = new Set(draft.dirtyFields.filter((name) => session.fields[name]));
        setStatus('unsaved', 'Restored your draft');
      }
      session.prompt = draft.prompt;
      session.panelInstruction = draft.panelInstruction || '';
      session.submitted = draft.submitted;
      session.previewRequested = recoverPreviewIntent(draft.previewRequested);
      const editor = session.fields[draft.caret?.field] || session.body;
      const max = editor.state.doc.content.size;
      const from = Math.max(0, Math.min(draft.caret?.from || 0, max));
      const to = Math.max(from, Math.min(draft.caret?.to || from, max));
      editor.commands.setTextSelection({ from, to });
      session.lastActive = editor;
      session.resumeView = () => {
        if (draft.caret?.focused) editor.commands.focus(undefined, { scrollIntoView: false });
        if (draft.scroll) window.scrollTo(draft.scroll.x, draft.scroll.y);
      };
    } catch (error) {
      setStatus('error', `Could not restore the local draft: ${error.message}. The stored draft has been kept.`);
      session.draftError = session.status.message;
      session.persist = () => false;
    } finally { restoring = false; }
  };

  const acceptSave = async (result, version, held) => {
    if (session.destroyed) return;
    if (reloadAfterSave && result.changed && result.revision !== model.revision) session.awaitingReload = true;
    session.known.add(result.revision);
    // Don't rebase a newer local draft onto externally merged content that
    // isn't in its editor yet. The next save must still check that overlap.
    if (!result.merged || session.version === version) session.base = result.revision;
    if (session.version === version) {
      session.dirtyFields = new Set(held);
      session.bodyDirty = false;
      if (!held.length) session.savedVersion = version;
    }
    setStatus(session.dirty() ? 'unsaved' : 'saved', held.length ? `The ${held.join(' and ')} needs one authorship before it can be saved` : '');
    if (result.merged && !session.dirty()) await session.refresh();
    session.submitted = null;
    session.persist();
  };
  const saveError = (error) => {
    if (error instanceof ApiError && error.status === 409) {
      session.conflict = { revision: error.body.revision, message: error.message };
      setStatus('conflict', error.message);
    } else setStatus('error', error.message);
    session.persist();
  };
  session.save = async ({ force = null } = {}) => {
    if (session.saving) {
      if (!await session.saving) return false;
      return session.save({ force });
    }
    if (!session.dirty() && !force) return true;
    if (session.conflict && !force) return false;
    const { body, held } = prepare(force);
    if (!body) {
      setStatus('unsaved', `The ${held.join(' and ')} has more than one authorship; select it and choose one`);
      return false;
    }
    const version = session.version;
    session.submitted = snapshot();
    session.persist();
    setStatus('saving');
    session.saving = (async () => {
      try {
        const result = await api.save(body);
        await acceptSave(result, version, held);
        return true;
      } catch (error) { saveError(error); return false; }
      finally { session.saving = null; }
    })();
    return session.saving;
  };

  // One request reaches the server before any collection-triggered reload.
  // The server saves first, then delivers the instruction against that revision.
  const acceptAsk = async (result, version, prompt) => {
    if (result.saved) await acceptSave(result.saved, version, []);
    if (prompt.target?.type === 'post' && !result.reviewRequired && session.panelInstruction === prompt.instruction) session.panelInstruction = '';
    session.prompt = result.reviewRequired && prompt.target?.type !== 'post' ? { ...prompt, submitted: false, needsTarget: true } : null;
    session.submitted = null;
    session.persist();
    return result;
  };
  let askInFlight = false;
  const sendRequest = async (request) => {
    if (session.saving && !await session.saving) throw new Error('Resolve the save before sending');
    if (session.conflict) throw new Error('Resolve the file conflict before sending');
    const { body, held } = prepare(null);
    if (held.length) throw new Error(`Choose one authorship for the ${held.join(' and ')} before sending`);
    const version = session.version;
    session.submitted = body ? snapshot() : null;
    session.persist();
    const prompt = request.target.type === 'post' ? { instruction: request.instruction, target: request.target } : session.prompt || { instruction: request.instruction, target: request.target };
    const submissionId = window.crypto.randomUUID();
    session.prompt = { ...prompt, submitted: true, submissionId };
    session.persist();
    try {
      const result = await api.ask({ ...request, submissionId, slug, revision: session.base, save: body });
      return await acceptAsk(result, version, prompt);
    } catch (error) {
      session.prompt = prompt;
      if (body) saveError(error); else session.persist();
      throw error;
    }
  };

  session.ask = async (request) => {
    if (askInFlight || session.prompt?.submitted) throw new Error('A request is already being sent');
    askInFlight = true;
    try { return await sendRequest(request); }
    finally { askInFlight = false; }
  };

  session.recoverSend = async () => {
    const prompt = session.prompt;
    if (!prompt?.submitted) return null;
    // Never replay an instruction. Check the durable receipt from the original
    // HTTP request, including a successful save that required retargeting.
    const receipt = prompt.submissionId ? await api.submission(prompt.submissionId, slug) : { status: 'unknown' };
    if (receipt.status === 'complete') {
      const current = snapshot();
      current.fields = { ...session.model.fields, ...current.fields };
      const version = matches(session.submitted, current) ? session.version : -1;
      return acceptAsk(receipt.result, version, prompt);
    }
    session.prompt = { ...prompt, submitted: false, needsTarget: true };
    if (receipt.status === 'failed') {
      saveError(new ApiError(receipt.failure.status, receipt.failure.body));
      return { reviewRequired: true, message: receipt.failure.body.error };
    }
    session.persist();
    return { reviewRequired: true, message: 'Send status is unknown. Check the request panel before sending again; your instruction has been kept' };
  };

  // Brings the editors in line with the file on disk, replacing only the
  // blocks that differ so the caret and undo history stay put.
  session.refresh = async () => {
    const next = await api.post(slug);
    if (session.destroyed) return;
    session.model = { ...session.model, ...next, rich: { ...session.model.rich, ...next.rich } };
    const { state } = session.body;
    const doc = state.schema.nodeFromJSON(next.doc);
    const start = state.doc.content.findDiffStart(doc.content);
    if (start !== null && start !== undefined) {
      let { a: endA, b: endB } = state.doc.content.findDiffEnd(doc.content);
      const overlap = start - Math.min(endA, endB);
      if (overlap > 0) {
        endA += overlap;
        endB += overlap;
      }
      const tr = state.tr
        .replace(start, endA, doc.slice(start, endB))
        .setMeta('addToHistory', false)
        .setMeta(RICH_CHANGE, true)
        .setMeta(PRESERVE, true)
        .setMeta('h-external', true);
      session.body.view.dispatch(tr);
    }
    for (const [field, editor] of Object.entries(session.fields)) {
      if (!next.fields[field] || session.dirtyFields.has(field)) continue;
      const fieldDoc = editor.schema.nodeFromJSON(next.fields[field]);
      if (!fieldDoc.eq(editor.state.doc))
        editor.view.dispatch(
          editor.state.tr
            .replaceWith(0, editor.state.doc.content.size, fieldDoc.content)
            .setMeta('addToHistory', false)
            .setMeta(PRESERVE, true)
            .setMeta('h-external', true)
        );
    }
    session.base = next.revision;
    session.known.add(next.revision);
    session.conflict = null;
    if (!session.dirty()) setStatus('saved', 'Updated from disk');
    session.emit('refreshed', next);
  };

  // A change on disk that the editor did not write.
  session.external = async (revision) => {
    if (session.known.has(revision)) return;
    if (session.dirty() || session.saving) {
      setStatus(session.status.state, 'The file changed on disk; merging on save');
      session.persist();
      return;
    }
    await session.refresh();
  };

  // Conflict resolution, only by explicit choice.
  session.discardAndReload = async () => {
    session.conflict = null;
    session.version = session.savedVersion;
    session.dirtyFields.clear();
    session.bodyDirty = false;
    await session.refresh();
    setStatus('saved', 'Reloaded from disk; your unsaved edits were discarded');
    session.persist();
  };
  session.overwrite = async () => {
    const target = session.conflict?.revision;
    if (!target) return;
    session.conflict = null;
    setStatus('unsaved');
    return session.save({ now: true, force: target });
  };

  session.highlightContext = (editor, range) => {
    const id = 'scribble-context-selection';
    const add = editor === session.body && range?.to > range?.from ? { id, ...range, className: 'h-context-selection' } : undefined;
    session.body.view.dispatch(session.body.state.tr.setMeta(pendingKey, { remove: id, add }));
  };

  session.pending = (editor, id, from, to) => editor.view.dispatch(editor.state.tr.setMeta(pendingKey, { add: { id, from, to } }));
  session.unpend = (editor, id) => editor.view.dispatch(editor.state.tr.setMeta(pendingKey, { remove: [id, `proposal-${id}`] }));
  session.mountProposal = (request, dom) => {
    const editor = session.body;
    const range = pendingRange(editor, request.id) || findQuote(editor.state.doc, request.target.quote);
    if (!range) return false;
    const end = editor.state.doc.resolve(range.to);
    const pos = end.parent.isTextblock ? end.after(end.depth) : range.to;
    editor.view.dispatch(editor.state.tr.setMeta(pendingKey, {
      remove: request.id,
      add: { id: request.id, ...range },
      widget: { id: `proposal-${request.id}`, pos, dom },
    }));
    return true;
  };

  // Accepting a proposal inserts it with the agent's label, never as human.
  const proposalTransaction = (request) => {
    if (request.post && request.post.slug !== slug) throw new Error('This proposal belongs to another post');
    const editor = session.body;
    const { fragment } = request.proposal;
    const range = pendingRange(editor, request.id) || findQuote(editor.state.doc, request.target.quote);
    if (!range) throw new Error('The text this proposal replaces is no longer in the post');
    const { schema } = editor.state;
    const nodes = fragment.content.map((json) => schema.nodeFromJSON(json));
    let tr = editor.state.tr;
    if (fragment.inline) tr = tr.replaceWith(range.from, range.to, nodes);
    else tr = tr.replaceRange(range.from, range.to, new Slice(Fragment.fromArray(nodes), 0, 0));
    tr.setMeta(PRESERVE, true).setMeta(RICH_CHANGE, true).setMeta(pendingKey, { remove: [request.id, `proposal-${request.id}`] });
    const end = tr.mapping.map(range.to, 1);
    tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(end, tr.doc.content.size))));
    return closeHistory(tr);
  };
  session.validateProposal = (request) => { proposalTransaction(request); };
  session.applyProposal = (request) => {
    const tr = proposalTransaction(request);
    Object.assign(session.model.rich, request.proposal.fragment.rich || {});
    session.body.view.dispatch(tr);
    session.body.view.dispatch(closeHistory(session.body.state.tr));
    session.body.commands.focus();
  };

  session.destroy = () => {
    session.persist();
    session.destroyed = true;
    listeners.clear();
    session.editors.forEach((editor) => editor.destroy());
  };
  session.restore();
  return session;
}
