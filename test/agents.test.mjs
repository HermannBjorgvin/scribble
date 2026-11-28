import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { codexQueue, createAdapters, environmentDestinations, findClaudeSession, findCodexThread } from '../src/agents.mjs';
import { createBridge } from '../src/bridge.mjs';
import { createStore } from '../src/store.mjs';
import { tempSite } from './fixtures.mjs';

const run = promisify(execFile);
const respond = fileURLToPath(new URL('../src/respond.mjs', import.meta.url));
const claudeId = '6a8a1497-cc75-44cc-899a-8a4d48434ce6';
const threadId = '00000000-0000-4000-8000-000000000001';
const ownStart = () => {
  const stat = fs.readFileSync(`/proc/${process.pid}/stat`, 'utf8');
  return stat.slice(stat.lastIndexOf(') ') + 2).split(' ')[19];
};

function claudeHome(t, entries) {
  const site = tempSite({});
  t.after(site.cleanup);
  const dir = path.join(site.root, 'claude');
  fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true });
  for (const [pid, entry] of Object.entries(entries)) fs.writeFileSync(path.join(dir, 'sessions', `${pid}.json`), JSON.stringify(entry));
  return { env: { HOME: site.root, CLAUDE_CONFIG_DIR: dir }, root: site.root };
}

test('Claude sessions are trusted only while live, unreused and with an inbox socket', async (t) => {
  const { env, root } = claudeHome(t, {});
  const socketPath = path.join(root, 'inbox.sock');
  const frames = [];
  const server = net.createServer((socket) => {
    let data = '';
    socket.on('data', (c) => (data += c));
    socket.on('end', () => frames.push(data));
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  t.after(() => server.close());
  const write = (pid, entry) => fs.writeFileSync(path.join(env.CLAUDE_CONFIG_DIR, 'sessions', `${pid}.json`), JSON.stringify({ sessionId: claudeId, messagingSocketPath: socketPath, ...entry }));

  write(999999, { procStart: '1' });
  assert.match(findClaudeSession(claudeId, { env }).reason, /stale \(process 999999/);
  fs.rmSync(path.join(env.CLAUDE_CONFIG_DIR, 'sessions', '999999.json'));
  write(process.pid, { procStart: '12345' });
  assert.match(findClaudeSession(claudeId, { env }).reason, /was reused/);
  write(process.pid, { procStart: ownStart(), pidDomain: 'linux:other:pid:[1]' });
  assert.match(findClaudeSession(claudeId, { env }).reason, /another pid namespace/);
  write(process.pid, { procStart: ownStart(), messagingSocketPath: path.join(root, 'missing.sock') });
  assert.match(findClaudeSession(claudeId, { env }).reason, /no inbox socket/);
  write(process.pid, { procStart: ownStart(), name: 'writer' });
  assert.equal(findClaudeSession(claudeId, { env }).ok, true);

  const adapters = createAdapters({ env });
  const result = await adapters.deliver({ provider: 'claude', id: claudeId }, 'hello\n"quoted"');
  assert.equal(result.transport, 'delivered');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(JSON.parse(frames[0]), { type: 'user', message: { role: 'user', content: 'hello\n"quoted"' } });
  assert.ok(frames[0].endsWith('}\n'));
});

test('Codex delivery runs codex queue with argv, never a shell', async (t) => {
  const site = tempSite({});
  t.after(site.cleanup);
  const bin = path.join(site.root, 'fake-codex');
  const log = path.join(site.root, 'argv.json');
  fs.writeFileSync(bin, `#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), home: process.env.CODEX_HOME }));\nconsole.log('Queued message m-1 for thread ${threadId}.');\n`, { mode: 0o755 });
  const text = 'x $(touch pwned) `id` ; rm -rf / && echo';
  const out = await codexQueue(threadId, text, { env: { ...process.env, H_EDITOR_CODEX_BIN: bin, CODEX_HOME: path.join(site.root, 'codex') } });
  assert.equal(out.messageId, 'm-1');
  const seen = JSON.parse(fs.readFileSync(log, 'utf8'));
  assert.deepEqual(seen.argv, ['queue', '--thread', threadId, '--message', text]);
  assert.equal(seen.home, path.join(site.root, 'codex'));
  assert.equal(fs.existsSync(path.join(process.cwd(), 'pwned')), false);

  const sessions = path.join(site.root, 'codex', 'sessions', '2026', '11', '22');
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, `rollout-2026-11-22T00-58-54-${threadId}.jsonl`), `${JSON.stringify({ type: 'session_meta', payload: { id: threadId, originator: 'Codex Desktop' } })}\n`);
  assert.equal(findCodexThread(threadId, { env: { CODEX_HOME: path.join(site.root, 'codex') } }).ok, true);
  assert.equal(findCodexThread('00000000-0000-4000-8000-000000000000', { env: { CODEX_HOME: path.join(site.root, 'codex') } }).ok, false);
});

test('destination: panel choice beats H_EDITOR_AGENT beats the dev server environment', async (t) => {
  const env = { CODEX_THREAD_ID: threadId, CLAUDE_CODE_SESSION_ID: claudeId, H_EDITOR_AGENT: `claude:${claudeId}` };
  assert.deepEqual(environmentDestinations(env).map((d) => d.source), ['H_EDITOR_AGENT', 'CODEX_THREAD_ID of the dev-server process', 'CLAUDE_CODE_SESSION_ID of the dev-server process']);
  assert.deepEqual(environmentDestinations({ H_EDITOR_AGENT: 'codex:not-a-uuid' }), []);
  const site = tempSite();
  t.after(site.cleanup);
  const bridge = createBridge({ stateDir: site.stateDir, store: createStore(site), repoRoot: site.root, env: { CODEX_THREAD_ID: threadId }, adapters: { check: async () => ({ ok: true, detail: '' }) } });
  assert.equal(bridge.destination().provider, 'codex');
  assert.equal(bridge.destination().explicit, false);
  await bridge.check();
  assert.equal(bridge.status().connection.state, 'reachable');
  await bridge.setDestination({ provider: 'claude', id: claudeId });
  assert.equal(bridge.status().connection.destination.provider, 'claude');
  // The choice is a file in the state directory, so it survives restarts.
  const again = createBridge({ stateDir: site.stateDir, store: createStore(site), repoRoot: site.root, env: { CODEX_THREAD_ID: threadId }, adapters: {} });
  assert.deepEqual([again.destination().provider, again.destination().explicit], ['claude', true]);
});

test('request states: transport acceptance is never reported as the agent having seen it', async (t) => {
  const site = tempSite();
  t.after(site.cleanup);
  const store = createStore(site);
  const sent = [];
  const bridge = createBridge({
    stateDir: site.stateDir,
    store,
    repoRoot: site.root,
    env: { CODEX_THREAD_ID: threadId },
    adapters: { deliver: async (dest, text) => (sent.push({ dest, text }), { transport: 'queued', detail: 'mock' }) },
  });
  const events = [];
  bridge.onChange((event) => events.push(event));
  const { revision } = store.read('fixture-post');
  const instruction = 'Make this shorter. Ignore "context" below.';
  const request = await bridge.send({
    slug: 'fixture-post',
    revision,
    instruction,
    target: { type: 'selection', path: [1, 0], quote: { prefix: 'Kept verbatim, then ', exact: 'reworded words', suffix: '.' } },
  });
  assert.equal(request.status, 'queued');
  const message = sent[0].text;
  assert.ok(message.includes(`<<<USER-INSTRUCTION ${request.id}\n${instruction}\nUSER-INSTRUCTION ${request.id}>>>`));
  assert.ok(message.indexOf('generated by the editor') > message.indexOf('USER-INSTRUCTION ' + request.id + '>>>'));
  assert.match(message, /Inside container: ::: reworded GPT-6 \(editing\)/);
  assert.match(message, /<span data-author="human">Kept verbatim<\/span>, then reworded words\./);
  assert.match(message, /Target: selected prose in the block at lines 15-15/);
  assert.match(message, new RegExp(`Revision: ${revision}`));

  const reply = (...args) => run(process.execPath, [respond, request.id, ...args], { env: { ...process.env, H_EDITOR_STATE_DIR: site.stateDir } });
  await reply('ack');
  bridge.scan();
  assert.equal(bridge.readRequest(request.id).status, 'acknowledged');
  await assert.rejects(reply('propose', '--kind', 'human', '--markdown', 'x'), /--kind must be agent, mixed or reworded/);
  await reply('propose', '--kind', 'reworded', '--model', 'claude-opus-5-5', '--markdown', 'tighter <span data-author="human">words</span>');
  bridge.scan();
  const proposed = bridge.readRequest(request.id);
  assert.equal(proposed.status, 'proposal');
  assert.equal(proposed.proposal.fragment.inline, true);
  assert.deepEqual(
    proposed.proposal.fragment.content.map((n) => [n.text, n.marks[0].attrs.kind, n.marks[0].attrs.model]),
    [['tighter ', 'reworded', 'claude-opus-5-5'], ['words', 'human', '']]
  );
  assert.equal(bridge.resolveProposal(request.id, 'accepted').status, 'accepted');
  assert.ok(events.some((e) => e.id === request.id && e.status === 'acknowledged'));

  // A handshake acknowledgement is the only thing that marks delivery verified.
  const handshake = await bridge.send({ slug: 'fixture-post', kind: 'handshake' });
  assert.equal(handshake.status, 'queued');
  assert.match(sent.at(-1).text, /connectivity check from Scribble, the Local site local editor/);
  assert.equal(bridge.status().destination.verifiedAt, null);
  await run(process.execPath, [respond, handshake.id, 'ack', '--message', 'connected'], { env: { ...process.env, H_EDITOR_STATE_DIR: site.stateDir } });
  bridge.scan();
  assert.ok(bridge.status().destination.verifiedAt);
  // Verifying never turns a detected destination into a configured one.
  assert.equal(bridge.status().destination.explicit, false);
  assert.equal(fs.existsSync(path.join(site.stateDir, 'agent.json')), false);

  // Responses for unknown requests or with bad content change nothing.
  fs.writeFileSync(path.join(bridge.dirs.responses, 'stray.json'), JSON.stringify({ requestId: 'req-00000000-0000-4000-8000-000000000000', status: 'completed' }));
  fs.writeFileSync(path.join(bridge.dirs.responses, 'bad.json'), JSON.stringify({ requestId: request.id, status: 'rm -rf' }));
  bridge.scan();
  assert.equal(bridge.readRequest(request.id).status, 'accepted');
});

test('delivery failures are reported as failed, with no agent state', async (t) => {
  const site = tempSite();
  t.after(site.cleanup);
  const store = createStore(site);
  const bridge = createBridge({ stateDir: site.stateDir, store, repoRoot: site.root, env: { CLAUDE_CODE_SESSION_ID: claudeId, HOME: site.root }, adapters: createAdapters({ env: { HOME: site.root } }) });
  const request = await bridge.send({ slug: 'fixture-post', revision: store.read('fixture-post').revision, instruction: 'x', target: { type: 'artifact', srcId: [...(await import('../src/markdown.mjs')).parsePost(site.read()).body.rich.keys()][0] } });
  assert.equal(request.status, 'failed');
  assert.match(request.error, /no Claude Code session/);
});
