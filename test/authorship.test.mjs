import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createAuthorshipRenderer } from '../src/authorship/render.mjs';
import { initAuthorship } from '../src/authorship/client.js';

const source = 'Human words.\n\n::: mixed Example model\n\nAgent advice with <span data-author="human">my exact words</span>.\n\n:::\n\n::: reworded\n\nA reworded paragraph.\n\n:::\n';
test('optional renderer keeps human overrides, known models and configurable labels', () => {
  const { html } = createAuthorshipRenderer({ labels: { mixed: 'Co-written' } }).renderContent(source);
  const dom = new JSDOM(html);
  const human = dom.window.document.querySelector('[data-provenance-kind="human"]');
  assert.equal(human.hasAttribute('title'), false);
  const mixed = dom.window.document.querySelector('[data-provenance-kind="mixed"]');
  assert.match(mixed.title, /Co-written · Model: Example model/);
  assert.equal(dom.window.document.querySelectorAll('[data-provenance-kind="human"]')[1].textContent, 'my exact words');
  assert.doesNotMatch(dom.window.document.querySelector('[data-provenance-kind="reworded"]').title, /Model:/);
  assert.equal(dom.window.document.querySelectorAll('span[tabindex]').length, 0);
  dom.window.close();
});

test('optional controls highlight only their target, expose paragraph details and clean up', () => {
  const { html } = createAuthorshipRenderer().renderContent(source);
  const dom = new JSDOM(`<div data-scribble-control data-target="#post"><label hidden data-scribble-toggle><input type="checkbox">Show AI disclosure</label></div><article id="post">${html}</article><article id="other">${html}</article>`);
  const { window } = dom;
  Object.assign(globalThis, { window, document: window.document, AbortController: window.AbortController });
  const stop = initAuthorship();
  initAuthorship(); // idempotent across page-load events
  assert.equal(document.querySelectorAll('.scribble-authorship-tooltip').length, 1);
  const toggle = document.querySelector('input');
  toggle.checked = true;
  toggle.dispatchEvent(new window.Event('change'));
  assert.equal(document.querySelector('#post').dataset.showAuthorship, 'true');
  assert.equal(document.querySelector('#other').dataset.showAuthorship, undefined);
  const blocks = document.querySelectorAll('#post [data-scribble-inspectable]');
  assert.equal(blocks.length, 2, 'one focus stop per attributed paragraph, no human-only stop');
  blocks[0].dispatchEvent(new window.FocusEvent('focusin', { bubbles: true }));
  assert.match(document.querySelector('[role=tooltip]').textContent, /Example model/);
  assert.ok(blocks[0].hasAttribute('aria-describedby'));
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
  assert.equal(document.querySelector('[role=tooltip]').hidden, true);
  stop();
  assert.equal(document.querySelectorAll('[data-scribble-inspectable]').length, 0);
  assert.equal(document.querySelectorAll('.scribble-authorship-tooltip').length, 0);
  dom.window.close();
});
