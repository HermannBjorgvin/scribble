// Editor chrome: the upper-right indicator and panel, the selection toolbar,
// the artifact handle, the Ask agent box and proposal cards.
import { DOMSerializer, Fragment } from '@tiptap/pm/model';
import { authorshipKinds, defaultLabels } from '../schema.mjs';
import { api } from './api.js';
import { attachToolbarPanel } from './toolbar-state.js';
import { previewSession } from './preview.js';
import { dockStyles, createPreviewToggle } from './dock.js';
import { h, place, short, time } from './dom.js';

const kindNames = { human: 'Me (verbatim)', reworded: 'Reworded by agent', mixed: 'Agent with my input', agent: 'Agent' };
const saveText = { saved: 'Saved', unsaved: 'Draft saved in tab', saving: 'Saving…', conflict: 'Conflict', error: 'Not saved' };
const requestText = {
  sending: 'sending',
  failed: 'not delivered',
  queued: 'queued by Codex (not yet seen)',
  delivered: 'delivered to Claude inbox (not yet seen)',
  acknowledged: 'acknowledged by agent',
  proposal: 'proposal ready',
  completed: 'completed by agent',
  declined: 'declined by agent',
  accepted: 'proposal accepted',
  rejected: 'proposal rejected',
};


function sendControl(disabled = false) {
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('fill', 'none');
  icon.setAttribute('stroke', 'currentColor');
  icon.setAttribute('stroke-width', '1.75');
  icon.setAttribute('stroke-linecap', 'round');
  icon.setAttribute('stroke-linejoin', 'round');
  icon.setAttribute('aria-hidden', 'true');
  icon.innerHTML = '<path d="m21 3-7 18-4-7-7-4 18-7Z"/><path d="m10 14 11-11"/>';
  return h('button', { type: 'submit', class: 'h-send h-send-icon', 'aria-label': 'Send', title: 'Send (Ctrl/⌘ Enter)', disabled }, icon);
}

// Authorship spans in a range, for the inspector.
export function authorshipIn(state, from, to) {
  const found = new Map();
  const add = (node) => {
    const mark = node.marks.find((m) => m.type.name === 'authorship');
    if (!mark) return;
    const key = `${mark.attrs.kind}|${mark.attrs.kind === 'human' ? '' : mark.attrs.model}`;
    found.set(key, { kind: mark.attrs.kind, model: mark.attrs.kind === 'human' ? '' : mark.attrs.model });
  };
  if (from === to) {
    const $pos = state.doc.resolve(from);
    const node = $pos.nodeBefore || $pos.nodeAfter;
    if (node?.isInline) add(node);
  } else state.doc.nodesBetween(from, to, (node) => (node.isInline ? add(node) : true));
  return [...found.values()];
}
const describe = (list) =>
  !list.length
    ? 'No text'
    : list.length > 1
      ? `${list.length} authorships`
      : `${kindNames[list[0].kind]}${list[0].model ? ` · ${list[0].model}` : ''}`;

export function createUI({ session, slug, labels = defaultLabels, toolbar: useDevToolbar = false }) {
  const root = h('div', { class: 'h-editor-ui', 'data-h-editor': '' });
  document.body.append(root);
  const controller = new window.AbortController();
  const { signal } = controller;
  let disposed = false;
  let askSending = false;
  const later = (fn) => setTimeout(() => { if (!disposed) fn(); }, 0);
  let agent = { destination: null, detected: [], connection: { state: 'unchecked' }, requests: [] };
  const toast = h('div', { class: 'h-toast', role: 'status', 'aria-live': 'polite', hidden: true });
  let toastTimer;
  const say = (text, ms = 3500) => {
    toast.textContent = text;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toast.hidden = true), ms);
  };

  // --- indicator & panel ---------------------------------------------------------
  const dot = h('span', { class: 'h-dot', 'aria-hidden': 'true' });
  const label = h('span', { class: 'h-label' });
  const indicator = h('button', { type: 'button', class: 'h-indicator', 'aria-expanded': 'false', 'aria-controls': 'h-panel', title: 'Scribble (local editor)' }, dot, label);
  let saveInProgress = false;
  const saveButton = h('button', { type: 'button', class: 'h-save', text: 'Save', title: 'Save Markdown (Ctrl/⌘ S)', disabled: true });
  saveButton.addEventListener('click', async () => {
    if (saveInProgress || session.saving || !session.dirty()) return;
    saveInProgress = true;
    renderIndicator();
    try { await session.save(); }
    catch (error) { say(error.message, 6000); }
    finally { saveInProgress = false; if (!disposed) renderIndicator(); }
  });
  const previewToggle = createPreviewToggle({ native: useDevToolbar, onChange: async previewCheckbox => {
    if (!previewCheckbox.checked) return;
    previewCheckbox.disabled = true;
    try {
      const result = await previewSession(session);
      if (result === 'waiting') say('Saved. Waiting for Astro to refresh…', 10000);
      else if (!result) { previewCheckbox.checked = false; say(session.status.message || 'Save the remaining changes before previewing.', 6000); }
    } catch (error) { previewCheckbox.checked = false; say(error.message, 6000); }
    finally { previewCheckbox.disabled = false; }
  } });
  const dock = h('div', { class: 'h-dock' }, h('style', { text: dockStyles }), previewToggle, indicator, saveButton);
  const panel = h('section', { id: 'h-panel', class: 'h-panel', hidden: true, 'aria-label': 'Scribble' });
  let toolbarPanel;
  const setPanelOpen = (open) => {
    if (toolbarPanel?.open(open)) return;
    panel.hidden = !open;
    indicator.setAttribute('aria-expanded', String(open));
    if (open) refreshAgent();
  };
  indicator.addEventListener('click', () => setPanelOpen(panel.hidden));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !ask.hidden) {
      closeAsk();
      active?.commands.focus();
    }
    if (event.key === 'Escape' && !panel.hidden && panel.contains(document.activeElement)) {
      setPanelOpen(false);
      if (!indicator.hidden) indicator.focus();
    }
  }, { signal });

  function renderIndicator() {
    const { state } = session.status;
    dot.dataset.state = state;
    const provider = agent.destination ? (agent.destination.provider === 'codex' ? 'Codex' : 'Claude') : 'No agent';
    label.textContent = `${session.draftError ? 'Draft not saved' : saveText[state] || state} · ${provider}`;
    toolbarPanel?.notify(state === 'conflict' || state === 'error');
    saveButton.disabled = !session.dirty() || Boolean(session.saving) || saveInProgress;
    panelSend.disabled = panelSending || !agent.destination || Boolean(session.prompt?.submitted);
    const send = ask.querySelector('[type=submit]');
    if (send) { send.disabled = askSending || !agent.destination || Boolean(session.prompt?.submitted); }
  }

  const providerSelect = h('select', { 'aria-label': 'Agent provider' }, h('option', { value: 'codex', text: 'Codex' }), h('option', { value: 'claude', text: 'Claude' }));
  const idInput = h('input', { type: 'text', spellcheck: 'false', autocomplete: 'off', placeholder: 'session / thread UUID', 'aria-label': 'Session or thread ID' });
  let editingDestination = false;
  idInput.addEventListener('input', () => (editingDestination = true));
  providerSelect.addEventListener('change', () => (editingDestination = true));

  let agentSeq = 0;
  async function refreshAgent() {
    const seq = ++agentSeq;
    let next, proposals;
    try {
      [next, proposals] = await Promise.all([api.agent(), api.proposals(slug)]);
    } catch (error) {
      next = { ...agent, connection: { state: 'unreachable', detail: error.message } };
    }
    if (disposed || seq !== agentSeq) return; // a newer refresh (or a Connect) superseded this one
    agent = next;
    if (proposals) syncProposals(proposals);
    const updates = new Map(agent.requests.map(request => [request.id, request]));
    history = history.map(request => updates.get(request.id) || request);
    renderPanel();
    renderIndicator();
  }
  async function guarded(button, task) {
    button.disabled = true;
    try {
      await task();
    } catch (error) {
      say(error.message, 6000);
    } finally {
      button.disabled = false;
    }
  }

  let panelSending = false;
  const panelInstruction = h('textarea', { rows: 2, placeholder: 'What should the agent add or change?', 'aria-label': 'Instruction about this post', required: true });
  panelInstruction.value = session.panelInstruction || '';
  panelInstruction.addEventListener('input', () => { session.panelInstruction = panelInstruction.value; session.persist(); });
  const panelSend = sendControl();
  const panelPrompt = h('form', { class: 'h-panel-prompt', 'aria-label': 'Post prompt' }, panelInstruction, panelSend);
  panelPrompt.addEventListener('submit', async event => {
    event.preventDefault();
    if (panelSending || !agent.destination || !panelInstruction.value.trim()) return;
    panelSending = true;
    panelSend.disabled = true;
    try {
      const result = await session.ask({ target: { type: 'post' }, instruction: panelInstruction.value });
      if (disposed) return;
      panelInstruction.value = session.panelInstruction || '';
      say(result.reviewRequired ? result.message : `Request ${requestText[result.status] || result.status}`, result.reviewRequired ? 10000 : 3500);
      refreshAgent(); loadHistory();
    } catch (error) { say(error.message, 6000); }
    finally { panelSending = false; if (!disposed) renderIndicator(); }
  });
  panelInstruction.addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); panelPrompt.requestSubmit(); }
  });
  let panelView = 'history';
  let historyScrollTop = 0;
  const compactRequestText = {
    sending: 'Sending', failed: 'Not delivered', queued: 'Queued', delivered: 'Delivered',
    acknowledged: 'Seen by agent', proposal: 'Ready to review', completed: 'Completed',
    declined: 'Declined', accepted: 'Accepted', rejected: 'Rejected',
  };
  let history = [];
  let historyCursor = null;
  let historyLoading = false;
  let historyError = '';
  let historyGeneration = 0;
  let historyObserver;
  async function loadHistory(more = false) {
    if (more && (historyLoading || !historyCursor)) return;
    const focusHistory = panel.getRootNode().activeElement?.classList.contains('h-load-more');
    const generation = ++historyGeneration;
    historyLoading = true;
    historyError = '';
    if (more) renderPanel();
    try {
      const page = await api.requests(slug, more ? historyCursor : null);
      if (disposed || generation !== historyGeneration) return;
      history = more ? [...new Map([...history, ...page.requests].map(request => [request.id, request])).values()] : page.requests;
      historyCursor = page.nextCursor;
    } catch (error) {
      if (disposed || generation !== historyGeneration) return;
      historyError = error.message;
    } finally {
      if (!disposed && generation === historyGeneration) { historyLoading = false; renderPanel(); if (focusHistory) panel.querySelector('.h-history-scroll')?.focus({ preventScroll: true }); }
    }
  }

  function requestRow(request) {
    const card = h('li', { class: 'h-request', dataset: { status: request.status } },
      h('p', { class: 'h-request-instruction', text: request.instruction || 'Agent request' }),
      h('div', { class: 'h-request-meta' },
        h('span', { class: 'h-request-status', text: compactRequestText[request.status] || request.status }),
        h('time', { class: 'h-muted', datetime: request.createdAt, text: time(request.createdAt) })),
      request.error ? h('p', { class: 'h-state-error', text: request.error }) : null);
    const answer = request.target?.type === 'post' && [...(request.events || [])].reverse().find(event => event.by === 'agent' && event.message && event.status !== 'acknowledged');
    if (answer) card.append(h('p', { class: 'h-request-answer', text: answer.message }));
    if (request.status === 'proposal' && request.proposal)
      card.append(h('button', { type: 'button', class: 'h-primary', text: 'Review', onclick: () => openProposal(request, { reveal: true }) }));
    return card;
  }

  function renderPanel() {
    const existingFeed = panel.querySelector('.h-history-scroll');
    if (existingFeed) historyScrollTop = existingFeed.scrollTop;
    historyObserver?.disconnect();
    const focused = panel.getRootNode().activeElement;
    const restoreFocus = focused === idInput || focused === providerSelect || focused === panelInstruction;
    const selection = focused === idInput || focused === panelInstruction ? [focused.selectionStart, focused.selectionEnd] : null;
    const dest = agent.destination;
    if (!editingDestination) {
      providerSelect.value = dest?.provider || 'codex';
      idInput.value = dest?.id || '';
    }
    const { state, message } = session.status;
    const provider = dest?.provider === 'claude' ? 'Claude Code' : 'Codex';
    const available = agent.connection.state === 'reachable';
    const connectionLabel = !dest ? 'Not connected' : available ? (dest.verifiedAt ? 'Connected' : 'Available') : agent.connection.state === 'unreachable' ? 'Unavailable' : 'Not checked';
    const connect = h('button', {
      type: 'button', class: 'h-primary', text: 'Connect',
      onclick: (event) => guarded(event.currentTarget, async () => {
        const id = idInput.value.trim();
        const next = id && (id !== dest?.id || providerSelect.value !== dest?.provider)
          ? await api.setDestination(providerSelect.value, id) : await api.check();
        agentSeq++;
        agent = next;
        editingDestination = false;
        panelView = 'history';
        renderPanel(); renderIndicator();
      }),
    });
    const connectionForm = h('div', { class: 'h-connection-form' },
      h('label', { class: 'h-field' }, h('span', { text: 'Agent' }), providerSelect),
      h('label', { class: 'h-field' }, h('span', { text: 'Session or thread ID' }), idInput),
      h('div', { class: 'h-row' }, connect),
      ...agent.detected.filter(d => !dest || d.id !== dest.id || d.provider !== dest.provider)
        .map(d => h('div', { class: 'h-row h-muted' }, `Detected ${d.provider}:${short(d.id)}`, h('button', {
          type: 'button', text: 'Use session', onclick: event => guarded(event.currentTarget, async () => {
            agent = await api.setDestination(d.provider, d.id); agentSeq++; editingDestination = false;
            panelView = 'history'; renderPanel(); renderIndicator();
          }),
        }))));
    const conflict = session.conflict ? h('div', { class: 'h-conflict', role: 'alert' },
      h('p', { text: `${session.conflict.message}. Nothing was overwritten.` }),
      h('div', { class: 'h-row' },
        h('button', { type: 'button', text: 'Discard mine and reload', onclick: event => guarded(event.currentTarget, () => session.discardAndReload()) }),
        h('button', { type: 'button', text: 'Overwrite file with mine…', onclick: event => {
          if (confirm('Replace the file on disk with your version? The other change will be lost (it stays in Git history only if it was committed).')) guarded(event.currentTarget, () => session.overwrite());
        } }))) : null;
    const more = h('button', { type: 'button', class: 'h-load-more', text: historyLoading ? 'Loading…' : historyError ? 'Retry' : 'Older requests', disabled: historyLoading, onclick: () => loadHistory(Boolean(historyCursor)) });
    const feed = h('div', { class: 'h-history-scroll', tabindex: 0, 'aria-label': 'Request history' },
      h('ul', { class: 'h-requests' }, history.map(requestRow)),
      historyError ? h('p', { class: 'h-state-error', role: 'status', text: historyError }) : null,
      historyCursor || historyLoading || historyError ? more : null);
    const historyRegion = h('div', { class: 'h-history' }, feed);
    const nativeIcon = useDevToolbar && window.customElements.get('astro-dev-toolbar-icon');
    const settingsIcon = nativeIcon ? h('astro-dev-toolbar-icon', { 'aria-hidden': true }) : '⚙';
    if (nativeIcon) settingsIcon.icon = 'gear';
    const settingsButton = h('button', { type: 'button', class: 'h-settings-button', 'aria-label': 'Connection settings', title: 'Connection settings', onclick: () => { panelView = 'connection'; renderPanel(); providerSelect.focus(); } },
      settingsIcon);
    const backButton = h('button', { type: 'button', class: 'h-settings-button', text: '←', 'aria-label': 'Back to requests', onclick: () => { panelView = 'history'; renderPanel(); panel.querySelector('[aria-label="Connection settings"]').focus(); } });
    panel.replaceChildren(...[
      h('header', { class: 'h-panel-head' },
        panelView === 'connection' ? h('div', { class: 'h-row' }, backButton, h('h2', { class: 'h-panel-title', text: 'Connection' })) : h('h2', { class: 'h-panel-title', text: 'Scribble' }),
        panelView === 'history' ? h('div', { class: 'h-row' }, h('span', { class: 'h-agent-summary', text: dest ? provider : 'No agent', title: connectionLabel, 'aria-label': `${dest ? provider : 'Agent'}: ${connectionLabel}`, dataset: { state: available ? 'available' : 'offline' } }), settingsButton) : null),
      conflict,
      state === 'error' ? h('p', { class: 'h-conflict', role: 'alert', text: message || 'Could not save.' }) : null,
      panelView === 'history' ? panelPrompt : null,
      panelView === 'history' ? (history.length || historyLoading || historyError ? historyRegion : null) : h('div', { class: 'h-connection-settings' },
        connectionForm,
        h('div', { class: 'h-row' },
          h('button', { type: 'button', text: 'Check connection', onclick: event => guarded(event.currentTarget, async () => { agent = await api.check(); agentSeq++; renderPanel(); renderIndicator(); }) }),
          h('button', { type: 'button', text: 'Send test', disabled: !dest, onclick: event => guarded(event.currentTarget, async () => {
            const request = await api.handshake(slug); say(`Connectivity check ${requestText[request.status] || request.status}`); refreshAgent();
          }) })),
        h('p', { class: 'h-muted', role: 'status', text: !available && agent.connection.detail ? agent.connection.detail : connectionLabel }))
    ].filter(Boolean));
    feed.scrollTop = historyScrollTop;
    const updateFade = () => { historyRegion.dataset.overflow = String(feed.scrollHeight - feed.clientHeight - feed.scrollTop > 2); };
    feed.addEventListener('scroll', updateFade, { passive: true });
    window.requestAnimationFrame?.(() => { if (feed.isConnected) updateFade(); });
    if (panelView === 'history' && historyCursor && !historyLoading && !historyError && window.IntersectionObserver) {
      historyObserver = new window.IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) loadHistory(true);
      }, { root: feed, rootMargin: '0px 0px 60px 0px' });
      historyObserver.observe(more);
    }
    if (restoreFocus && focused.isConnected) {
      focused.focus({ preventScroll: true });
      if (selection) focused.setSelectionRange(...selection);
    }
  }

  // --- toolbar ---------------------------------------------------------------------
  const toolbar = h('div', { class: 'h-toolbar', role: 'toolbar', 'aria-label': 'Text tools', hidden: true });
  const formatRow = h('div', { class: 'h-group' });
  const formats = [
    ['bold', 'B', 'Bold (Mod-B)'],
    ['italic', 'I', 'Italic (Mod-I)'],
    ['code', '‹›', 'Code'],
    ['strike', 'S', 'Strikethrough'],
  ];
  const formatButtons = formats.map(([mark, text, title]) =>
    h('button', { type: 'button', class: `h-fmt h-fmt-${mark}`, title, 'aria-label': title, text, onclick: () => active?.chain().focus().toggleMark(mark).run() })
  );
  const linkButton = h('button', { type: 'button', class: 'h-fmt', title: 'Link', text: 'Link', onclick: () => openLink() });
  formatRow.append(...formatButtons, linkButton);
  const authorPlaceholder = h('option', { value: '', disabled: true, text: 'Choose authorship' });
  const authorSelect = h('select', { 'aria-label': 'Authorship', title: 'Authorship of the selected text' },
    authorPlaceholder,
    ...authorshipKinds.map((kind) => h('option', { value: kind, text: kindNames[kind], title: labels[kind] }))
  );
  const authorChip = h('span', { class: 'h-author' }, authorSelect);
  authorSelect.addEventListener('change', () => applyAuthor(authorSelect.value));
  const mainRow = h('div', { class: 'h-row' }, formatRow);
  const linkRow = h('div', { class: 'h-row', hidden: true });
  toolbar.append(mainRow, linkRow);
  toolbar.addEventListener('mousedown', (event) => {
    if (!event.target.closest('input, textarea, select')) event.preventDefault();
  });

  let active = null;
  let caretMode = false;
  let pasteHint = null;

  function updateToolbar() {
    if (!active) return;
    const { from, to, empty } = active.state.selection;
    if (active.state.selection.node) return (toolbar.hidden = true);
    if (empty && !caretMode) return (toolbar.hidden = true);
    const marks = active.schema.marks;
    formatRow.hidden = empty || !marks.bold;
    linkButton.hidden = !marks.link;
    formatButtons.forEach((button, i) => {
      const mark = formats[i][0];
      button.hidden = !marks[mark];
      button.setAttribute('aria-pressed', String(Boolean(marks[mark] && active.isActive(mark))));
    });
    const list = authorshipIn(active.state, from, to);
    const pasted = pasteHint && pasteHint.editor === active;
    const heldField = active.field && session.held?.includes(active.field);
    // Attribution is automatic during ordinary editing. Only ask for a choice
    // when pasted text has no known origin or a single-value field cannot save.
    if (pasted || heldField) {
      authorSelect.setAttribute('aria-label', pasted ? 'Pasted text origin' : 'Field authorship');
      mainRow.append(authorChip);
    } else authorChip.remove();
    authorPlaceholder.textContent = pasted ? 'Pasted text: choose origin' : describe(list);
    authorPlaceholder.hidden = !pasted && list.length === 1;
    authorSelect.value = !pasted && list.length === 1 ? list[0].kind : '';
    authorChip.dataset.kind = list.length === 1 ? list[0].kind : 'many';
    toolbar.hidden = formatRow.hidden && !pasted && !heldField && linkRow.hidden;
  }

  function applyAuthor(kind) {
    if (!active || !authorshipKinds.includes(kind)) return;
    const { from, to } = active.state.selection;
    const range = from === to ? wordAt(active.state, from) : { from, to };
    if (!range) return say('Select the text whose authorship you want to change');
    const list = authorshipIn(active.state, from, to);
    // Only carry a known model across when the selection has one attribution.
    const knownModel = list.length === 1 && list[0].kind !== 'human' ? list[0].model : '';
    pasteHint = null;
    active.chain().setTextSelection(range).setMark('authorship', { kind, model: kind === 'human' ? '' : knownModel }).run();
    linkRow.hidden = true;
    updateToolbar();
    positionAsk();
  }
  function openAuthor() {
    linkRow.hidden = true;
    updateToolbar();
    authorSelect.focus({ preventScroll: true });
  }
  function openLink() {
    if (!active) return;
    const href = active.getAttributes('link').href || '';
    const input = h('input', { type: 'url', placeholder: 'https://…', value: href, 'aria-label': 'Link address' });
    const apply = () => {
      const value = input.value.trim();
      const chain = active.chain().focus().extendMarkRange('link');
      (value ? chain.setLink({ href: value }) : chain.unsetLink()).run();
      linkRow.hidden = true;
    };
    input.addEventListener('keydown', (event) => event.key === 'Enter' && (event.preventDefault(), apply()));
    linkRow.replaceChildren(input, h('button', { type: 'button', text: 'Apply', onclick: apply }), h('button', { type: 'button', text: 'Remove', onclick: () => ((input.value = ''), apply()) }));
    linkRow.hidden = false;
    updateToolbar();
    input.focus();
  }
  function wordAt(state, pos) {
    const $pos = state.doc.resolve(pos);
    const text = $pos.parent.textBetween(0, $pos.parent.content.size, ' ', ' ');
    let a = $pos.parentOffset;
    let b = a;
    while (a > 0 && /\S/.test(text[a - 1])) a--;
    while (b < text.length && /\S/.test(text[b])) b++;
    return b > a ? { from: $pos.start() + a, to: $pos.start() + b } : null;
  }

  for (const editor of session.editors) {
    editor.on('focus', () => {
      active = editor;
      updateToolbar();
    });
    editor.on('blur', () => later(updateToolbar));
    editor.on('selectionUpdate', () => {
      if (editor === active) {
        linkRow.hidden = true;
        updateToolbar();
      }
    });
    editor.on('update', ({ transaction }) => {
      if (transaction.getMeta('h-external')) return;
      caretMode = false;
      if (editor === active && active.state.selection.empty) { toolbar.hidden = true; closeAsk(); }
    });
    editor.view.dom.addEventListener('pointerup', (event) => {
      // The page-level data-h-editor marker also lives on <html>. Ignore only
      // actual editor chrome, including proposals embedded inside the article.
      if (event.target.closest?.('.h-editor-ui')) return;
      if (event.target.closest?.('.editor-rich') && event.target.closest('button, a, input, select, textarea, iframe, summary, label, canvas, video, audio')) return;
      caretMode = true;
      active = editor;
      later(() => {
        const selected = editor.state.selection.node;
        if (selected?.type.name === 'richBlock') {
          const dom = [...editor.view.dom.querySelectorAll('[data-rich-block]')].find((element) => element.dataset.richBlock === selected.attrs.srcId);
          if (dom) openAsk({ type: 'artifact', ...selected.attrs, dom });
          return;
        }
        openAsk({ type: 'text' }, { focus: !editor.state.selection.empty });
      });
    });
    editor.view.dom.addEventListener('keydown', (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key === '.') {
        event.preventDefault();
        caretMode = true;
        openAsk({ type: 'text' });
      }
    });
    editor.view.dom.addEventListener('keyup', (event) => {
      if (event.shiftKey && !editor.state.selection.empty) { active = editor; openAsk({ type: 'text' }); }
    }, { signal });
  }
  window.addEventListener('scroll', () => { if (!ask.hidden) positionAsk(); }, { passive: true, signal });
  window.addEventListener('resize', () => { if (!ask.hidden) positionAsk(); }, { signal });

  // --- artifacts -------------------------------------------------------------------
  const handle = h('button', { type: 'button', class: 'h-rich-handle', hidden: true });
  const quill = h('span', { 'aria-hidden': 'true' });
  // Feather's quill, also used by the Astro toolbar (src/icons/feather.svg).
  quill.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.24 12.24a6 6 0 0 0-8.49-8.49L5 10.5V19h8.5z"/><path d="M16 8 2 22M17.5 15H9"/></svg>';
  handle.append(quill);
  let handleTarget = null;
  let selectingWithHandle = false;
  const richTabStops = new Map();
  function syncRichTabStops() {
    if (disposed) return;
    for (const dom of session.body?.view.dom.querySelectorAll('.editor-rich') || []) {
      if (richTabStops.has(dom)) continue;
      richTabStops.set(dom, { tab: dom.getAttribute('tabindex'), keys: dom.getAttribute('aria-keyshortcuts') });
      if (!dom.hasAttribute('tabindex')) dom.tabIndex = 0;
      dom.setAttribute('aria-keyshortcuts', 'Enter');
    }
  }
  function positionHandle() {
    if (!handleTarget?.isConnected || (!ask.hidden && askTarget?.dom === handleTarget)) { handle.hidden = true; return; }
    const rect = handleTarget.getBoundingClientRect();
    if (rect.bottom <= 0 || rect.top >= window.innerHeight) { handle.hidden = true; return; }
    // Inside the block, so the pointer can reach the quill without crossing a gap.
    place(handle, { left: rect.left + 8, right: rect.right - 8, top: rect.top + 8, bottom: rect.top + 8 }, { below: true, align: 'end', gap: 0 });
  }
  function showHandle(dom) {
    handleTarget = dom;
    const info = session.model.rich[dom.dataset.richBlock];
    const label = `Edit ${info?.label || dom.dataset.richKind || 'block'} with agent`;
    handle.setAttribute('aria-label', label);
    handle.title = label;
    positionHandle();
  }
  function editRichBlock(dom) {
    if (!dom?.isConnected) return;
    const srcId = dom.dataset.richBlock;
    const info = session.model.rich[srcId];
    let position;
    session.body.state.doc.descendants((node, pos) => {
      if (node.type.name === 'richBlock' && node.attrs.srcId === srcId) { position = pos; return false; }
    });
    if (position === undefined) return;
    selectingWithHandle = true;
    try { session.body.commands.setNodeSelection(position); }
    finally { selectingWithHandle = false; }
    openAsk({ type: 'artifact', srcId, kind: dom.dataset.richKind, label: info?.label, dom });
  }
  handle.addEventListener('click', () => editRichBlock(handleTarget));
  // Retain the selection on pointer activation; keyboard activation remains native.
  handle.addEventListener('mousedown', event => event.preventDefault());
  syncRichTabStops();
  session.on('refreshed', syncRichTabStops);
  session.body?.on?.('update', syncRichTabStops);
  session.on('rich', (selected) => {
    if (!selected) { handle.hidden = true; return; }
    if (selectingWithHandle) return;
    const { dom, srcId } = selected;
    const info = session.model.rich[srcId];
    later(() => openAsk({ type: 'artifact', srcId, kind: dom.dataset.richKind, label: info?.label, dom }));
  });
  document.addEventListener('pointerover', (event) => {
    const dom = event.target.closest?.('.ProseMirror .editor-rich');
    if (dom) {
      if (dom !== handleTarget || handle.hidden) showHandle(dom);
    } else if (!handle.contains(event.target) && document.activeElement !== handle && handleTarget && !handleTarget.classList.contains('is-selected')) {
      handle.hidden = true;
      handleTarget = null;
    }
  }, { signal });
  document.addEventListener('focusin', event => {
    if (event.target.matches?.('.ProseMirror .editor-rich')) showHandle(event.target);
  }, { signal });
  document.addEventListener('keydown', event => {
    if (event.key === 'Enter' && event.target.matches?.('.ProseMirror .editor-rich')) {
      event.preventDefault();
      editRichBlock(event.target);
    }
  }, { capture: true, signal });
  window.addEventListener('scroll', () => handleTarget && positionHandle(), { passive: true, signal });
  window.addEventListener('resize', () => handleTarget && positionHandle(), { signal });

  // --- ask -------------------------------------------------------------------------
  const ask = h('form', { class: 'h-ask', hidden: true, 'aria-label': 'Agent prompt' });
  let askTarget = null;
  let askEditor = null;
  function closeAsk() {
    ask.hidden = true;
    session.prompt = null;
    session.highlightContext(null);
    session.persist();
  }
  function positionAsk() {
    if (!askEditor || !ask._selection) return;
    const max = askEditor.state.doc.content.size;
    const rect = askTarget?.dom?.isConnected ? askTarget.dom.getBoundingClientRect() : askEditor.view.coordsAtPos(Math.min(ask._selection.to, max));
    place(ask, rect, { below: true });
  }
  function openAsk(target, { focus = true, text } = {}) {
    const editor = target.type === 'artifact' ? session.body : active;
    if (!editor || disposed) return;
    active = editor;
    const selection = editor.state.selection;
    const previous = session.prompt;
    const sameTarget = previous && previous.field === (editor.field || null) && previous.from === selection.from && previous.to === selection.to && previous.target?.srcId === target.srcId;
    const instruction = h('textarea', {
      rows: 1, placeholder: 'Ask for an edit…',
      'aria-label': 'Instruction for the agent', required: true,
    });
    instruction.value = text ?? ((sameTarget || previous?.needsTarget) && previous?.target?.type !== 'post' ? previous.instruction : '');
    askTarget = target;
    askEditor = editor;
    ask._selection = { from: selection.from, to: selection.to };
    session.highlightContext(editor, target.type === 'artifact' ? null : ask._selection);
    const remember = () => {
      session.prompt = { target: { type: target.type, srcId: target.srcId, kind: target.kind, label: target.label }, field: editor.field || null, ...ask._selection, instruction: instruction.value };
      session.persist();
    };
    instruction.addEventListener('input', remember);
    const send = sendControl(!agent.destination);
    const dismiss = h('button', {
      type: 'button', class: 'h-close', text: '×', title: 'Close prompt (Esc)', 'aria-label': 'Close prompt',
      onclick: () => { closeAsk(); editor.commands.focus(undefined, { scrollIntoView: false }); },
    });
    ask.replaceChildren(
      h('div', { class: 'h-prompt-input' },
        h('span', { class: 'h-prompt-quill', 'aria-hidden': 'true' }), instruction, send, dismiss),
      toolbar
    );
    ask.onsubmit = async (event) => {
      event.preventDefault();
      if (askSending || !agent.destination || !instruction.value.trim()) return;
      askSending = true;
      send.disabled = true;
      try {
        const request = await sendAsk(target, editor, instruction.value);
        if (request?.reviewRequired) {
          ask.hidden = true;
          session.highlightContext(null);
          say(request.message, 10000);
        } else closeAsk();
      } catch (error) { say(error.message, 6000); }
      finally { askSending = false; if (!disposed) renderIndicator(); }
    };
    instruction.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); ask.requestSubmit(); }
    });
    caretMode = true;
    if (target.type === 'artifact') toolbar.hidden = true;
    else { active = editor; updateToolbar(); }
    handle.hidden = true;
    positionAsk();
    remember();
    if (focus) instruction.focus({ preventScroll: true });
  }
  document.addEventListener('pointerdown', (event) => {
    if (!root.contains(event.target) && !session.editors.some((editor) => editor.view.dom.contains(event.target))) { ask.hidden = true; session.highlightContext(null); }
  }, { signal });

  function quoteFor(doc, from, to) {
    const text = (a, b) => doc.textBetween(Math.max(0, a), Math.min(doc.content.size, b), '\n', ' ');
    return { prefix: text(from - 200, from).slice(-200), exact: text(from, to), suffix: text(to, to + 200).slice(0, 200) };
  }
  function blockPath(doc, pos) {
    const $pos = doc.resolve(pos);
    const count = (parent, index) => {
      let n = 0;
      for (let i = 0; i < index; i++) {
        const child = parent.child(i);
        if (!(child.type.name === 'paragraph' && child.content.size === 0)) n++;
      }
      return n;
    };
    const top = $pos.index(0);
    const topNode = doc.child(top);
    return [count(doc, top), topNode.type.name === 'authorshipSection' && $pos.depth >= 2 ? count(topNode, $pos.index(1)) : null];
  }

  async function sendAsk(target, editor, instruction) {
    let body;
    let anchor = null;
    if (target.type === 'artifact') body = { type: 'artifact', srcId: target.srcId, kind: target.kind, label: target.label };
    else if (editor !== session.body) body = { type: 'field', field: editor.field, label: editor.field };
    else {
      const { from, to, empty } = ask._selection || editor.state.selection;
      const $from = editor.state.doc.resolve(from);
      const $to = editor.state.doc.resolve(to);
      body = {
        type: empty ? 'insertion' : 'selection',
        path: blockPath(editor.state.doc, from),
        quote: quoteFor(editor.state.doc, from, to),
        inline: $from.sameParent($to),
        label: empty ? 'Insertion point' : 'Selected text',
      };
      anchor = { from, to };
    }
    const request = await session.ask({ target: body, instruction });
    if (disposed) return;
    if (request.reviewRequired) return request;
    if (anchor) session.pending(editor, request.id, anchor.from, anchor.to);
    say(`Request ${requestText[request.status] || request.status}`);
    refreshAgent();
    loadHistory();
    return request;
  }

  // --- proposals ---------------------------------------------------------------------
  const proposalCards = new Map();
  function syncProposals(requests) {
    const ids = new Set(requests.map((request) => request.id));
    for (const [id, entry] of proposalCards) if (!ids.has(id)) {
      session.unpend(session.body, id);
      entry.card.remove();
      proposalCards.delete(id);
    }
    for (const request of requests) openProposal(request);
  }
  function openProposal(request, { reveal = false } = {}) {
    if (request.post.slug !== slug) return say('Open this request’s post to review its proposal');
    const existing = proposalCards.get(request.id);
    if (existing?.markdown === request.proposal.markdown && existing.card.isConnected) {
      if (reveal) { setPanelOpen(false); existing.card.scrollIntoView({ block: 'center', behavior: 'instant' }); }
      return;
    }
    const proposal = h('section', { class: 'h-editor-ui h-proposal h-inline-proposal', 'data-h-editor': '', contenteditable: 'false', 'aria-label': 'Agent proposal' });
    const editor = session.body;
    const { schema } = editor;
    const fragment = Fragment.fromArray(request.proposal.fragment.content.map((json) => schema.nodeFromJSON(json)));
    const preview = h('div', { class: 'h-preview prose', 'data-show-authorship': 'true' });
    const serializer = DOMSerializer.fromSchema(schema);
    if (request.proposal.fragment.inline) preview.append(h('p', {}, serializer.serializeFragment(fragment)));
    else preview.append(serializer.serializeFragment(fragment));
    const rich = request.proposal.fragment.rich || {};
    for (const placeholder of preview.querySelectorAll('[data-rich-block]')) {
      const info = rich[placeholder.dataset.richBlock];
      if (!info) continue;
      if (/^HTML <(?:script|style|link|meta)>$/.test(info.label)) {
        placeholder.replaceWith(h('p', { class: 'h-muted', text: `${info.label} · see Source below` }));
        continue;
      }
      // Unaccepted HTML must not run scripts, navigate the parent or leak its
      // styles into the editor. The accepted block itself is not an iframe.
      const frame = h('iframe', { class: 'h-rich-preview', title: `Preview: ${info.label}`, sandbox: '' });
      const base = document.createElement('base');
      base.href = document.baseURI;
      frame.srcdoc = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: http: data: blob:; style-src 'unsafe-inline'; font-src https: http: data:; form-action 'none'">${base.outerHTML}<style>body{font:16px system-ui;margin:12px;color:#222;background:#fff}img,svg,video{max-width:100%}pre{white-space:pre-wrap}iframe{display:none}</style>${info.html}`;
      placeholder.replaceWith(frame);
    }
    if (Object.keys(rich).length) {
      preview.append(h('p', { class: 'h-muted', text: 'Static preview. Scripts start after Save and page reload, or through the site’s editor hooks.' }),
        h('details', {}, h('summary', { text: 'Source' }), h('pre', { text: request.proposal.markdown })));
    }
    let deciding = false;
    const decide = async (decision) => {
      if (deciding) return;
      deciding = true;
      try {
        if (decision === 'accepted') session.validateProposal(request);
        await api.decide(request.id, decision);
        if (decision === 'accepted') session.applyProposal(request);
        else session.unpend(editor, request.id);
        proposalCards.delete(request.id);
        proposal.remove();
        refreshAgent();
      } catch (error) {
        say(error.message, 6000);
      } finally { deciding = false; }
    };
    proposal.replaceChildren(
      h('div', { class: 'h-muted', text: `Proposal · ${kindNames[request.proposal.kind]}${request.proposal.model ? ` · ${request.proposal.model}` : ''}` }),
      preview,
      h('div', { class: 'h-row' },
        h('button', { type: 'button', text: 'Accept', onclick: () => decide('accepted') }),
        h('button', { type: 'button', text: 'Reject', onclick: () => decide('rejected') })
      )
    );
    proposalCards.set(request.id, { card: proposal, markdown: request.proposal.markdown });
    if (!session.mountProposal(request, proposal)) {
      // A stale or ambiguous target must not silently move to another passage.
      proposal.prepend(h('p', { text: 'The original location could not be found. Review the request and select the text again.' }));
      proposal.querySelector('button').disabled = true;
      root.append(proposal);
      proposal.classList.remove('h-inline-proposal');
      place(proposal, dock.getBoundingClientRect(), { below: true });
    }
    if (reveal) { setPanelOpen(false); proposal.scrollIntoView({ block: 'center', behavior: 'instant' }); }

  }

  async function onAgentEvent(event) {
    if (event?.type === 'request' && event.id) {
      try {
        const request = await api.request(event.id);
        if (disposed) return;
        if (request.post?.slug === slug) {
          if (request.kind !== 'handshake') {
            const records = new Map(history.map(item => [item.id, item]));
            records.set(request.id, request);
            history = [...records.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
          }
          if (request.status === 'proposal' && request.proposal) openProposal(request);
          else if (['completed', 'declined', 'failed'].includes(request.status)) {
            session.unpend(session.body, request.id);
            const note = [...request.events].reverse().find((e) => e.by === 'agent' && e.message)?.message;
            say(`Agent ${request.status}${note ? `: ${note}` : ''}`, 6000);
          } else if (request.status === 'acknowledged') say('The agent acknowledged the request');
        }
      } catch {
        /* Panel refresh below shows the state. */
      }
    }
    refreshAgent();
  }

  root.append(dock, panel, handle, ask, toast);
  if (useDevToolbar) toolbarPanel = attachToolbarPanel(panel, {
    mounted() { indicator.hidden = true; },
    opened() { refreshAgent(); },
    fallback() { panel.hidden = true; root.append(panel); indicator.hidden = false; },
  });
  session.on('status', () => {
    if (active) updateToolbar();
    renderIndicator();
    if (!panel.hidden) renderPanel();
  });
  session.on('refreshed', () => refreshAgent());
  session.on('draft-error', (message) => { renderIndicator(); say(message, 8000); });
  renderIndicator();
  refreshAgent();
  loadHistory();
  if ((session.prompt?.submitted || session.prompt?.needsTarget) && !session.prompt.notified) {
    setPanelOpen(true);
    session.prompt.notified = true;
    session.persist();
  }
  if (session.prompt?.instruction && session.prompt.target?.type !== 'post' && !session.prompt.submitted && !session.prompt.needsTarget) {
    const saved = session.prompt;
    active = session.fields[saved.field] || session.body;
    const dom = saved.target.srcId && [...session.body.view.dom.querySelectorAll('[data-rich-block]')].find((node) => node.dataset.richBlock === saved.target.srcId);
    if (saved.target.type !== 'artifact' || dom) later(() => openAsk({ ...saved.target, dom }, { focus: false, text: saved.instruction }));
  }
  return {
    destroy: () => { historyObserver?.disconnect(); historyGeneration++; toolbarPanel?.destroy(); disposed = true; agentSeq++; controller.abort(); for (const [dom, original] of richTabStops) { if (original.tab === null) dom.removeAttribute('tabindex'); else dom.setAttribute('tabindex', original.tab); if (original.keys === null) dom.removeAttribute('aria-keyshortcuts'); else dom.setAttribute('aria-keyshortcuts', original.keys); } clearTimeout(toastTimer); for (const [id, entry] of proposalCards) { session.unpend(session.body, id); entry.card.remove(); } proposalCards.clear(); root.remove(); },
    say,
    onAgentEvent,
    externalPaste: ({ editor, from, to }) => {
      pasteHint = { editor };
      active = editor;
      editor.chain().focus().setTextSelection({ from, to }).run();
      caretMode = true;
      openAsk({ type: 'text' }, { focus: false });
      openAuthor();
      say('Pasted text is marked as agent-written until you choose its origin', 6000);
    },
  };
}
