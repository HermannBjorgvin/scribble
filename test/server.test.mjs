import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createEditorApi, guard } from '../src/server.mjs';
import { createStore } from '../src/store.mjs';
import { createBridge } from '../src/bridge.mjs';
import { parsePost } from '../src/markdown.mjs';
import { tempSite, typeOver, fixturePost } from './fixtures.mjs';

const token = 'test-token-0123456789abcdefghij';

async function serve(t, options = {}) {
  const site = tempSite();
  const store = createStore(site);
  const deliveries = [];
  const bridge = createBridge({
    stateDir: site.stateDir,
    store,
    repoRoot: site.root,
    env: {},
    adapters: { check: async () => ({ ok: true, detail: 'mock' }), deliver: async (_destination, message) => { deliveries.push(message); return { transport: 'queued', detail: 'mock queue' }; } },
  });
  const api = createEditorApi({
    store,
    bridge,
    token,
    root: site.root,
    render: (markdown) => `<div class="rendered">${markdown.length}</div>`,
    ...options,
  });
  const server = http.createServer((req, res) => {
    req.url = req.url.replace(/^\/__editor\/api/, '');
    api(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(() => {
    server.close();
    site.cleanup();
  });
  const call = (method, path, { body, headers = {} } = {}) =>
    new Promise((resolve, reject) => {
      const data = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method,
          path: `/__editor/api${path}`,
          headers: {
            host: `127.0.0.1:${port}`,
            'x-h-editor-token': token,
            ...(data !== null ? { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}` } : {}),
            ...headers,
          },
        },
        (res) => {
          let text = '';
          res.on('data', (c) => (text += c));
          res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
        }
      );
      req.on('error', reject);
      if (data !== null) req.write(data);
      req.end();
    });
  return { site, call, port, deliveries };
}

test('preview waits for Astro content refresh and reports refresh failures', async (t) => {
  let began, release;
  const started = new Promise((resolve) => { began = resolve; });
  const pending = new Promise((resolve) => { release = resolve; });
  let fail = false;
  const { call } = await serve(t, { refreshContent: async () => {
    began();
    await pending;
    if (fail) throw new Error('Collection refresh failed');
  } });
  let answered = false;
  const response = call('POST', '/preview', { body: {} }).then((value) => { answered = true; return value; });
  await started;
  assert.equal(answered, false);
  release();
  assert.deepEqual(await response, { status: 200, body: { ready: true } });
  fail = true;
  assert.equal((await call('POST', '/preview', { body: {} })).status, 500);
});

test('editor API serves and saves allowlisted posts with revision checks', async (t) => {
  const { site, call } = await serve(t);
  const model = await call('GET', '/post?slug=fixture-post');
  assert.equal(model.status, 200);
  assert.equal(model.body.path, 'posts/fixture-post.md');
  const doc = typeOver(parsePost(fixturePost).body.doc, 'some', 'new');
  const saved = await call('POST', '/save', { body: { slug: 'fixture-post', baseRevision: model.body.revision, doc } });
  assert.equal(saved.status, 200);
  assert.match(site.read(), /<span data-author="human">new<\/span>/);
  site.write(site.read().replace('<span data-author="human">new</span>', 'disk'));
  const stale = await call('POST', '/save', { body: { slug: 'fixture-post', baseRevision: saved.body.revision, doc: typeOver(doc, 'new', 'mine') } });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.conflict, true);
  assert.match(site.read(), / disk words/);
  assert.equal((await call('GET', '/post?slug=..%2F..%2Fetc%2Fpasswd')).status, 404);
  assert.equal((await call('POST', '/save', { body: { slug: 'fixture-post', baseRevision: 'x', fields: { draft: {} } } })).status, 400);
  assert.equal((await call('GET', '/nothing')).status, 404);
});

test('editor API refuses requests that are not same-origin page requests', async (t) => {
  const { call, port } = await serve(t);
  assert.equal((await call('GET', '/post?slug=fixture-post', { headers: { 'x-h-editor-token': '' } })).status, 401);
  assert.equal((await call('GET', '/post?slug=fixture-post', { headers: { 'x-h-editor-token': token.replace('0', '1') } })).status, 401);
  assert.equal((await call('GET', '/agent', { headers: { host: `rebind.example:${port}` } })).status, 403);
  assert.equal((await call('GET', '/agent', { headers: { host: '127.0.0.1:1' } })).status, 403);
  assert.equal((await call('GET', '/agent', { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.equal((await call('POST', '/agent/check', { body: {}, headers: { origin: 'http://evil.example' } })).status, 403);
  assert.equal((await call('POST', '/agent/check', { body: {}, headers: { origin: '' } })).status, 403);
  assert.equal((await call('POST', '/agent/check', { body: {}, headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await call('POST', '/save', { body: 'x'.repeat(3 * 1024 * 1024) })).status, 413);
  assert.throws(() => guard({ socket: { remoteAddress: '192.168.1.20', localPort: port }, headers: { host: `127.0.0.1:${port}` }, method: 'GET' }, token), /this machine/);
});

test('asking requires an explicit instruction and a configured session', async (t) => {
  const { call } = await serve(t);
  const model = await call('GET', '/post?slug=fixture-post');
  const target = { type: 'selection', path: [0, null], quote: { exact: 'some', prefix: 'with ', suffix: ' words' } };
  const none = await call('POST', '/agent/ask', { body: { slug: 'fixture-post', revision: model.body.revision, target, instruction: 'shorter' } });
  assert.equal(none.status, 422);
  assert.match(none.body.error, /Configure an agent session/);
  await call('POST', '/agent/destination', { body: { provider: 'codex', id: '00000000-0000-4000-8000-000000000001' } });
  assert.equal((await call('POST', '/agent/ask', { body: { slug: 'fixture-post', revision: model.body.revision, target, instruction: '  ' } })).status, 422);
  const sent = await call('POST', '/agent/ask', { body: { slug: 'fixture-post', revision: model.body.revision, target, instruction: 'shorter' } });
  assert.equal(sent.status, 200);
  assert.equal(sent.body.status, 'queued');
  assert.equal((await call('POST', '/agent/destination', { body: { provider: 'shell', id: 'rm -rf /' } })).status, 422);
});

test('the session endpoint hands its token only to same-origin pages', async (t) => {
  const { call, port } = await serve(t);
  const page = await call('GET', '/session', { headers: { 'x-h-editor-token': '', 'sec-fetch-site': 'same-origin' } });
  assert.equal(page.status, 200);
  assert.equal(page.body.token, token);
  assert.deepEqual(Object.keys(page.body), ['token']);
  for (const headers of [
    { 'x-h-editor-token': '' },
    { 'x-h-editor-token': '', 'sec-fetch-site': 'cross-site' },
    { 'x-h-editor-token': '', 'sec-fetch-site': 'same-site' },
    { 'x-h-editor-token': '', 'sec-fetch-site': 'same-origin', origin: 'http://evil.test' },
    { 'x-h-editor-token': '', 'sec-fetch-site': 'same-origin', host: `evil.test:${port}` },
  ])
    assert.equal((await call('GET', '/session', { headers })).status, 403, JSON.stringify(headers));
  const model = await call('GET', '/post?slug=fixture-post');
  assert.equal(model.body.path, 'posts/fixture-post.md');
  assert.match(Object.values(model.body.rich)[0].html, /class="rendered"/);
});

test('Save & send delivers against the saved revision in one API call', async (t) => {
  const { site, call } = await serve(t);
  const model = (await call('GET', '/post?slug=fixture-post')).body;
  const doc = typeOver(parsePost(fixturePost).body.doc, 'some', 'new');
  await call('POST', '/agent/destination', { body: { provider: 'codex', id: '00000000-0000-4000-8000-000000000001' } });
  const sent = await call('POST', '/agent/ask', { body: {
    slug: 'fixture-post', revision: model.revision,
    save: { slug: 'fixture-post', baseRevision: model.revision, doc },
    target: { type: 'selection', path: [0, null], quote: { exact: 'new', prefix: 'with ', suffix: ' words' } },
    instruction: 'Reword the selected word',
  } });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.status, 'queued');
  assert.equal(sent.body.post.revision, sent.body.saved.revision);
  assert.match(site.read(), /<span data-author="human">new<\/span>/);
});

test('Send returns a successful merged save without a false conflict or delivery, and its receipt survives reload', async (t) => {
  const { site, call } = await serve(t);
  const model = (await call('GET', '/post?slug=fixture-post')).body;
  site.write(site.read().replace('Last paragraph.', 'Last paragraph edited externally.'));
  await call('POST', '/agent/destination', { body: { provider: 'codex', id: '00000000-0000-4000-8000-000000000001' } });
  const submissionId = 'b504738a-54ab-4c6e-9621-4bf963da3861';
  const body = { submissionId, slug: 'fixture-post', revision: model.revision,
    save: { slug: 'fixture-post', baseRevision: model.revision, doc: typeOver(model.doc, 'some', 'new') },
    target: { type: 'selection', path: [0, null], quote: { exact: 'new', prefix: 'with ', suffix: ' words' } }, instruction: 'Reword this' };
  const sent = await call('POST', '/agent/ask', { body });
  assert.equal(sent.status, 200);
  assert.equal(sent.body.reviewRequired, true);
  assert.equal(sent.body.saved.merged, true);
  assert.match(site.read(), />new<\/span>/);
  assert.match(site.read(), /edited externally/);
  assert.equal((await call('GET', '/agent')).body.requests.length, 0);
  const receipt = await call('GET', `/agent/submission?id=${submissionId}&slug=fixture-post`);
  assert.equal(receipt.body.status, 'complete');
  assert.deepEqual(receipt.body.result, sent.body);
  assert.equal((await call('POST', '/agent/ask', { body })).status, 422, 'a repeated submission cannot deliver twice');
});


test('request history pages all of one post, excluding handshakes and other posts', async t => {
  const { site, call } = await serve(t);
  const write = (id, slug = 'fixture-post', kind = 'instruction') => fs.writeFileSync(path.join(site.stateDir, 'requests', `${id}.json`), JSON.stringify({
    id, kind, post: { slug }, status: 'completed', instruction: id,
    createdAt: '2026-01-02T12:00:00Z', events: [],
  }));
  for (let i = 0; i < 45; i++) write(`req-${String(i).padStart(3, '0')}`);
  write('req-other', 'other');
  write('req-handshake', 'fixture-post', 'handshake');
  const first = await call('GET', '/agent/requests?slug=fixture-post');
  assert.equal(first.status, 200);
  assert.equal(first.body.requests.length, 20);
  // A new request at the front must not shift the older-page boundary.
  write('req-999');
  const second = await call('GET', `/agent/requests?slug=fixture-post&before=${first.body.nextCursor}`);
  const third = await call('GET', `/agent/requests?slug=fixture-post&before=${second.body.nextCursor}`);
  assert.equal(second.body.requests.length, 20);
  assert.equal(third.body.requests.length, 5);
  assert.equal(third.body.nextCursor, null);
  const ids = [...first.body.requests, ...second.body.requests, ...third.body.requests].map(record => record.id);
  assert.equal(new Set(ids).size, 45);
  assert.ok(!ids.includes('req-handshake') && !ids.includes('req-other'));
  assert.equal((await call('GET', '/agent/requests?slug=../secret')).status, 404);
  assert.equal((await call('GET', '/agent/requests?slug=fixture-post', { headers: { 'x-h-editor-token': 'wrong' } })).status, 401);
});


test('whole-post requests deliver the saved source with a post-wide instruction, not a selection', async t => {
  const { site, call, deliveries } = await serve(t);
  await call('POST', '/agent/destination', { body: { provider: 'codex', id: '11111111-1111-1111-1111-111111111111' } });
  const model = (await call('GET', '/post?slug=fixture-post')).body;
  const result = await call('POST', '/agent/ask', { body: { slug: 'fixture-post', revision: model.revision, target: { type: 'post' }, instruction: 'Review the structure of this post' } });
  assert.equal(result.status, 200);
  const record = JSON.parse(fs.readFileSync(path.join(site.stateDir, 'requests', result.body.id + '.json'), 'utf8'));
  assert.equal(record.context.source, fixturePost);
  assert.equal(record.target.type, 'post');
  assert.match(deliveries[0], /Target: the whole post/);
  assert.match(deliveries[0], /For a question, answer through complete without changing the file/);
  assert.doesNotMatch(deliveries[0], /Propose Markdown that replaces the selected text/);
});
