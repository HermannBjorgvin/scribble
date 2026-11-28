// Repro: selection/field Ask prompt can submit twice while the first send is in flight.
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
const S = '../src/client/';
test('Ctrl+Enter twice in the Ask prompt sends once', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/posts/example/' });
  globalThis.window = dom.window; globalThis.document = dom.window.document; globalThis.Event = dom.window.Event;
  const { api } = await import(S + 'api.js');
  const agent = { destination: { provider: 'codex', id: 'x' }, connection: { state: 'reachable' }, detected: [], requests: [] };
  api.agent = async () => agent; api.proposals = async () => []; api.requests = async () => ({ requests: [], nextCursor: null });
  const handlers = {};
  const field = { field: 'title', state: { selection: { from: 1, to: 3, empty: false }, doc: { content: { size: 10 }, nodesBetween() {} } },
    schema: { marks: {} }, isActive: () => false, on: (e, f) => (handlers[e] = f),
    view: { dom: document.createElement('div'), coordsAtPos: () => ({ left: 0, right: 0, top: 0, bottom: 0 }) }, commands: { focus() {} } };
  document.body.append(field.view.dom);
  let calls = 0; let release;
  const session = { persist: () => true, editors: [field], fields: { title: field }, body: { view: { dom: document.createElement('div') } }, status: { state: 'saved' }, model: { rich: {} },
    dirty: () => false, on: () => {}, highlightContext() {}, ask: () => { calls++; return new Promise(r => (release = r)); } };
  const { createUI } = await import(S + 'ui.js');
  const ui = createUI({ session, slug: 'example' });
  await new Promise(r => setTimeout(r, 0));
  handlers.focus();
  field.view.dom.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: '.', ctrlKey: true, bubbles: true }));
  assert.equal(document.querySelector('.h-ask select'), null);
  assert.equal(document.querySelector('.h-reword'), null);
  const textarea = document.querySelector('.h-ask textarea');
  textarea.value = 'Shorten this';
  const enter = () => textarea.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
  enter(); enter();
  await new Promise(r => setTimeout(r, 0));

  release({ id: 'req-1', status: 'queued' });
  await new Promise(r => setTimeout(r, 0));
  ui.destroy();
  dom.window.close();
  assert.equal(calls, 1, 'expected a single send');
});
