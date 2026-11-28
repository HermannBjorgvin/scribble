import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { api } from '../src/client/api.js';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

test('panel prioritizes this post, keeps history visible and preserves a session edit during refresh', async t => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/posts/example/' });
  const previous = new Map(['document', 'window'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true });
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true });
  const oldApi = { agent: api.agent, proposals: api.proposals, check: api.check, requests: api.requests };
  let ui;
  t.after(() => {
    ui?.destroy(); Object.assign(api, oldApi); dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  const request = (id, slug, status, kind = 'instruction') => ({ id, kind, post: { slug }, status, instruction: id, createdAt: '2026-01-02T12:00:00Z', events: [] });
  const agent = {
    destination: { provider: 'codex', id: 'original-session', source: 'dev server', verifiedAt: '2026-01-02T12:00:00Z' },
    connection: { state: 'reachable', detail: 'Found locally' }, detected: [],
    requests: [request('Current request', 'example', 'queued'), request('Completed request', 'example', 'accepted'), request('Other post request', 'other', 'queued'), request('Handshake', 'example', 'completed', 'handshake')],
  };
  let checks = 0;
  api.agent = async () => agent;
  api.proposals = async () => [];
  const historyCalls = [];
  api.requests = async (slug, cursor) => {
    historyCalls.push([slug, cursor]);
    return cursor ? { requests: [request('Older completed request', 'example', 'completed')], nextCursor: null }
      : { requests: agent.requests.filter(record => record.post.slug === slug && record.kind !== 'handshake'), nextCursor: 'Completed request' };
  };
  api.check = async () => { checks++; return agent; };
  const listeners = new Map();
  let sent;
  let failSend = true;
  const session = { persist: () => {}, ask: async request => { sent = request; if (failSend) throw new Error('Test delivery failed'); session.panelInstruction = ''; return { id: 'sent-post-request', status: 'queued' }; }, editors: [], fields: {}, status: { state: 'saved' }, base: 'sha256:abc123', model: { path: 'content/posts/example.md' }, dirty: () => false, on: (event, fn) => listeners.set(event, fn) };
  const { createUI } = await import('../src/client/ui.js');
  ui = createUI({ session, slug: 'example' });
  await tick();
  document.querySelector('.h-indicator').click();
  await tick();
  const save = document.querySelector('.h-dock .h-save');
  assert.equal(save.hidden, false);
  assert.equal(save.disabled, true);
  session.dirty = () => true; listeners.get('status')();
  assert.equal(save.disabled, false);
  session.dirty = () => false; listeners.get('status')();
  assert.equal(save.disabled, true);
  assert.equal(save.hidden, false);
  const panel = document.querySelector('#h-panel');
  assert.match(panel.textContent, /Current request/);
  assert.doesNotMatch(panel.textContent, /Other post request|Handshake|Save now|\bnull\b/);
  const feed = panel.querySelector('.h-history-scroll');
  assert.match(feed.textContent, /Completed request/);
  assert.equal(feed.closest('details'), null);
  assert.equal(panel.querySelector('details'), null);
  assert.equal(panel.querySelector('[aria-label="Session or thread ID"]'), null);
  feed.scrollTop = 80;
  panel.querySelector('.h-load-more').click();
  await tick();
  assert.match(panel.querySelector('.h-history-scroll').textContent, /Older completed request/);
  assert.equal(panel.querySelector('.h-history-scroll').scrollTop, 80);
  assert.equal(panel.querySelector('.h-load-more'), null);
  assert.deepEqual(historyCalls, [['example', null], ['example', 'Completed request']]);

  const prompt = panel.querySelector('[aria-label="Instruction about this post"]');
  prompt.value = 'Improve the structure'; prompt.focus(); prompt.setSelectionRange(3, 7);
  prompt.dispatchEvent(new window.Event('input', { bubbles: true }));
  listeners.get('status')();
  assert.equal(document.activeElement, prompt);
  assert.equal(prompt.selectionStart, 3);
  assert.equal(session.panelInstruction, 'Improve the structure');
  panel.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await tick();
  assert.equal(prompt.value, 'Improve the structure', 'failed delivery retains the instruction');
  assert.deepEqual(sent, { target: { type: 'post' }, instruction: 'Improve the structure' });
  failSend = false;
  panel.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await tick();
  assert.equal(prompt.value, '');
  // Reload the older page after sending refreshed history.
  panel.querySelector('.h-load-more').click(); await tick();
  panel.querySelector('.h-history-scroll').scrollTop = 80;
  panel.querySelector('[aria-label="Connection settings"]').click();
  assert.equal(panel.querySelector('details'), null);
  const input = panel.querySelector('[aria-label="Session or thread ID"]');
  input.focus(); input.value = 'my-new-session'; input.setSelectionRange(3, 6);
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  listeners.get('status')();
  assert.equal(document.activeElement, input);
  assert.equal(input.value, 'my-new-session');
  assert.equal(input.selectionStart, 3);
  assert.equal(input.selectionEnd, 6);
  assert.ok(panel.querySelector('[aria-label="Back to requests"]'));
  [...panel.querySelectorAll('button')].find(button => button.textContent === 'Check connection').click();
  await tick();
  assert.equal(checks, 1);
  panel.querySelector('[aria-label="Back to requests"]').click();
  assert.match(panel.querySelector('.h-history-scroll').textContent, /Older completed request/);
  assert.equal(panel.querySelector('.h-history-scroll').scrollTop, 80);
});
