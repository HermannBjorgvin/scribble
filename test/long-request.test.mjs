// Repro: whole-post request for a long post loses the respond commands in the delivered message.
import test from 'node:test';
import assert from 'node:assert/strict';
const P = '../';
const { tempSite, fixturePost } = await import(P + 'test/fixtures.mjs');
const { createStore } = await import(P + 'src/store.mjs');
const { createBridge } = await import(P + 'src/bridge.mjs');
test('long whole-post request keeps respond instructions', async (t) => {
  const long = fixturePost + '\n' + Array.from({ length: 400 }, (_, i) => `Paragraph ${i} with enough words to make a long post body here.`).join('\n\n') + '\n';
  const site = tempSite({ 'fixture-post': long });
  t.after(site.cleanup);
  const store = createStore(site);
  const sent = [];
  const bridge = createBridge({ stateDir: site.stateDir, store, repoRoot: site.root, env: { CODEX_THREAD_ID: '00000000-0000-4000-8000-000000000001' },
    adapters: { deliver: async (d, text) => (sent.push(text), { transport: 'queued', detail: 'mock' }) } });
  const { revision } = store.read('fixture-post');
  const req = await bridge.send({ slug: 'fixture-post', revision, instruction: 'Is the structure clear?', target: { type: 'post' } });
  const msg = sent[0];
  assert.match(msg, /Acknowledge first/);
  assert.match(msg, / complete --message/);
  assert.match(msg, /Contract:/);
  assert.ok(msg.length < 24576);
  assert.ok(req.id);
});
