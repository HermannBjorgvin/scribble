import test from 'node:test';
import assert from 'node:assert/strict';
import { attachToolbarPanel, registerToolbar } from '../src/client/toolbar-state.js';

test('toolbar adopts the panel regardless of initialization order and releases it on navigation', () => {
  const events = [];
  const panel = {};
  const connection = attachToolbarPanel(panel, { fallback: () => events.push('fallback') });
  assert.equal(connection.open(true), false);
  const stop = registerToolbar({ mount: owner => events.push(owner.panel), toggle: state => events.push(state), notify: state => events.push(['notify',state]), empty: () => events.push('empty') });
  assert.equal(connection.open(true), true);
  connection.notify(true);
  assert.deepEqual(events, [panel,true,['notify',true]]);
  stop();
  assert.equal(events.at(-1), 'fallback');
  connection.destroy();
  const stop2 = registerToolbar({ mount: owner => events.push(owner.panel), empty: () => events.push('empty') });
  const next = attachToolbarPanel(panel, {});
  next.destroy();
  assert.equal(events.at(-1), 'empty');
  stop2();
});
