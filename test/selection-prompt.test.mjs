import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { api } from '../src/client/api.js';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

test('mouse selection opens the prompt under the page editor marker; a caret keeps prose focus', async t => {
  const dom = new JSDOM('<!doctype html><html data-h-editor="on"><body></body></html>', { url: 'http://localhost/posts/example/' });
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
  const element = document.createElement('div');
  element.tabIndex = 0;
  element.innerHTML = '<p>A passage to edit.</p>';
  document.body.append(element);
  const editor = {
    state: { selection: { from: 1, to: 8, empty: false }, doc: { content: { size: 30 }, nodesBetween() {}, resolve: () => ({ nodeBefore: null, nodeAfter: null }) } },
    schema: { marks: {} }, isActive: () => false, on() {},
    view: { dom: element, coordsAtPos: () => ({ left: 10, right: 100, top: 10, bottom: 30 }) },
    commands: { focus: () => element.focus() },
  };
  const session = { persist() {}, editors: [editor], fields: {}, body: editor, status: { state: 'saved' }, model: { rich: {} }, dirty: () => false, on() {}, highlightContext() {} };
  const { createUI } = await import('../src/client/ui.js');
  ui = createUI({ session, slug: 'example' });
  await tick();
  const release = target => target.dispatchEvent(new dom.window.MouseEvent('pointerup', { bubbles: true }));
  release(element.querySelector('p'));
  await tick();
  const prompt = document.querySelector('.h-ask');
  assert.equal(prompt.hidden, false, 'page-level data-h-editor must not suppress prose selection');
  assert.equal(document.activeElement, prompt.querySelector('textarea'));
  assert.deepEqual({ from: session.prompt.from, to: session.prompt.to }, { from: 1, to: 8 });

  prompt.querySelector('[aria-label="Close prompt"]').click();
  editor.state.selection = { from: 8, to: 8, empty: true };
  element.focus();
  release(element.querySelector('p'));
  await tick();
  assert.equal(prompt.hidden, false);
  assert.equal(document.activeElement, element, 'a prose click must keep the writing cursor');

  prompt.querySelector('[aria-label="Close prompt"]').click();
  const proposal = document.createElement('div');
  proposal.className = 'h-editor-ui h-inline-proposal';
  proposal.dataset.hEditor = '';
  element.append(proposal);
  release(proposal);
  await tick();
  assert.equal(prompt.hidden, true, 'inline proposal chrome must not open another prompt');
});
