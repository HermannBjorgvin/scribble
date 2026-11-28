import test from 'node:test';
import assert from 'node:assert/strict';
import { recoveryDocument } from '../src/client/document.js';
import { recoverPreviewIntent, resumePreview } from '../src/client/preview.js';
import { api } from '../src/client/api.js';

test('recovery ignores generated heading IDs and container fences, preserving source IDs and authorship', () => {
  const a = { type: 'doc', content: [{ type: 'heading', attrs: { level: 2, id: 'old' }, content: [{ type: 'text', text: 'New', marks: [{ type: 'authorship', attrs: { kind: 'human' } }] }] }, { type: 'authorshipSection', attrs: { kind: 'agent', model: 'Test', fence: null }, content: [{ type: 'richBlock', attrs: { srcId: 'a' } }] }] };
  const b = structuredClone(a);
  b.content[0].attrs.id = 'new';
  b.content[1].attrs.fence = '::: agent Test';
  assert.deepEqual(recoveryDocument(a), recoveryDocument(b));
  b.content[1].content[0].attrs.srcId = 'b';
  assert.notDeepEqual(recoveryDocument(a), recoveryDocument(b));
  b.content[1].content[0].attrs.srcId = 'a';
  b.content[0].content[0].marks[0].attrs.kind = 'agent';
  assert.notDeepEqual(recoveryDocument(a), recoveryDocument(b));
});

test('Preview resumes only a recent reload, never a later visit or history navigation', () => {
  const intent = { at: 1000 };
  assert.deepEqual(recoverPreviewIntent(intent, { now: 1100, navigation: 'reload' }), intent);
  for (const navigation of ['navigate', 'back_forward']) assert.equal(recoverPreviewIntent(intent, { now: 1100, navigation }), null);
  assert.equal(recoverPreviewIntent(intent, { now: 31000, navigation: 'reload' }), null);
  assert.equal(recoverPreviewIntent(true, { now: 1100, navigation: 'reload' }), null);
});

test('a failed Preview resume leaves the editor available and clears the pending intent', async () => {
  const preview = api.preview;
  api.preview = async () => { throw new Error('Content loader failed'); };
  const messages = [];
  const session = { previewRequested: { at: Date.now() }, persist: () => true, dirty: () => false, save: async () => true };
  try {
    await resumePreview(session, { say: (message) => messages.push(message) });
    assert.equal(session.previewRequested, false);
    assert.match(messages[0], /Content loader failed/);
  } finally { api.preview = preview; }
});

test('navigating away while Preview saves cancels the later navigation', async () => {
  const { previewSession } = await import('../src/client/preview.js');
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const session = { persist: () => true, dirty: () => false, save: () => pending };
  let navigated = false;
  const result = previewSession(session, () => { navigated = true; });
  session.previewRequested = null;
  release(true);
  assert.equal(await result, false);
  assert.equal(navigated, false);
});

test('Preview waits for a collection save reload, then a clean session can navigate', async () => {
  const { previewSession } = await import('../src/client/preview.js');
  const preview = api.preview;
  let refreshed = 0, navigated = 0;
  api.preview = async () => { refreshed++; };
  const session = { persist: () => true, dirty: () => false, save: async () => { session.awaitingReload = true; return true; } };
  try {
    assert.equal(await previewSession(session, () => navigated++), 'waiting');
    assert.equal(refreshed, 0);
    assert.equal(navigated, 0);
    assert.ok(session.previewRequested);
    const restored = { persist: () => true, dirty: () => false, save: async () => true };
    assert.equal(await previewSession(restored, () => navigated++), true);
    assert.equal(refreshed, 1);
    assert.equal(navigated, 1);
  } finally { api.preview = preview; }
});
