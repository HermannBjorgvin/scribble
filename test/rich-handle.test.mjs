import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { api } from '../src/client/api.js';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

test('the hover quill and keyboard select the rich block without replacing its iframe', async t => {
  const dom = new JSDOM('<!doctype html><body><article class="ProseMirror" tabindex="0"><figure class="editor-rich" data-rich-block="embed-1" data-rich-kind="figure"><iframe title="Interactive demo"></iframe></figure></article></body>', { url: 'http://localhost/posts/example/' });
  const previous = new Map(['window', 'document'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true });
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true });
  const oldApi = { agent: api.agent, proposals: api.proposals, requests: api.requests };
  let ui;
  t.after(() => {
    ui?.destroy(); Object.assign(api, oldApi); dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  api.agent = async () => ({ destination: null, connection: {}, detected: [], requests: [] });
  api.proposals = async () => [];
  api.requests = async () => ({ requests: [], nextCursor: null });
  const article = document.querySelector('article');
  const figure = document.querySelector('figure');
  const frame = figure.querySelector('iframe');
  figure.getBoundingClientRect = () => ({ left: 20, right: 600, top: 80, bottom: 400 });
  const node = { type: { name: 'richBlock' }, attrs: { srcId: 'embed-1' } };
  const listeners = new Map();
  const selections = [];
  const editor = {
    state: { selection: { from: 1, to: 1, empty: true }, doc: { content: { size: 30 }, descendants: visit => visit(node, 7) } },
    schema: { marks: {} }, on() {},
    view: { dom: article },
    commands: {
      focus: () => article.focus(),
      setNodeSelection(position) {
        selections.push(position);
        editor.state.selection = { from: position, to: position + 1, empty: false, node };
        listeners.get('rich')?.({ srcId: 'embed-1', dom: figure, node });
      },
    },
  };
  const session = { persist() {}, editors: [editor], fields: {}, body: editor, status: { state: 'saved' }, model: { rich: { 'embed-1': { label: 'Interactive demo' } } }, dirty: () => false, on: (name, fn) => listeners.set(name, fn), highlightContext() {} };
  const { createUI } = await import('../src/client/ui.js');
  ui = createUI({ session, slug: 'example' });
  await tick();
  assert.equal(figure.tabIndex, 0);
  frame.dispatchEvent(new dom.window.MouseEvent('pointerover', { bubbles: true }));
  const quill = document.querySelector('.h-rich-handle');
  assert.equal(quill.tagName, 'BUTTON');
  assert.equal(quill.hidden, false);
  assert.match(quill.getAttribute('aria-label'), /Edit Interactive demo/);
  quill.click();
  await tick();
  assert.deepEqual(selections, [7]);
  assert.equal(session.prompt.target.type, 'artifact');
  assert.equal(session.prompt.target.srcId, 'embed-1');
  assert.equal(document.activeElement, document.querySelector('.h-ask textarea'));
  assert.equal(figure.querySelector('iframe'), frame, 'keep the running embed mounted');
  assert.equal(quill.hidden, true);
  window.dispatchEvent(new dom.window.Event('scroll'));
  assert.equal(quill.hidden, true, 'do not reshow the quill over its open prompt');

  document.querySelector('[aria-label="Close prompt"]').click();
  figure.focus();
  assert.equal(quill.hidden, false);
  figure.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  assert.deepEqual(selections, [7, 7]);
  assert.equal(document.activeElement, document.querySelector('.h-ask textarea'));
  ui.destroy(); ui = null;
  assert.equal(figure.hasAttribute('tabindex'), false);
  assert.equal(figure.hasAttribute('aria-keyshortcuts'), false);
  assert.equal(figure.querySelector('iframe'), frame);
});
