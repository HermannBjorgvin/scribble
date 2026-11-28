import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createPreviewToggle } from '../src/client/dock.js';

test('Preview works with toolbar preferences disabled and upgrades to the native toggle when available', async () => {
  const dom = new JSDOM('<body></body>');
  globalThis.window = dom.window; globalThis.document = dom.window.document;
  let changed = 0;
  const label = createPreviewToggle({ native: true, checked: true, onChange: () => changed++ });
  document.body.append(label);
  const fallback = label.querySelector('input');
  assert.equal(label.hidden, false);
  assert.equal(fallback.checked, true);
  fallback.click();
  assert.equal(changed, 1);
  class Toggle extends window.HTMLElement {
    constructor() { super(); this.input = document.createElement('input'); this.input.type = 'checkbox'; this.attachShadow({ mode: 'open' }).append(this.input); }
  }
  window.customElements.define('astro-dev-toolbar-toggle', Toggle);
  await Promise.resolve();
  const native = label.querySelector('astro-dev-toolbar-toggle');
  assert.ok(native);
  assert.equal(native.toggleStyle, 'gray');
  assert.equal(native.input.checked, false);
  label.querySelector('span').click();
  assert.equal(native.input.checked, true);
  assert.equal(changed, 2);
  dom.window.close();
});
