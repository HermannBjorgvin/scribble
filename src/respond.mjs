#!/usr/bin/env node
// Agent-side reply to an in-place editor request. See AGENT_CONTRACT.md.
//
//   respond.mjs [--state DIR] <request-id> ack [--message TEXT]
//   respond.mjs [--state DIR] <request-id> propose --kind agent|mixed|reworded
//        [--model NAME] (--file PATH | --markdown TEXT | --stdin) [--message TEXT]
//   respond.mjs [--state DIR] <request-id> complete --message TEXT
//   respond.mjs [--state DIR] <request-id> decline|fail --message TEXT
//
// The state directory is the editor's `stateDir` (each request message
// spells it out); otherwise H_EDITOR_STATE_DIR, otherwise ./.editor-local.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const args = process.argv.slice(2);
let stateDir = process.env.H_EDITOR_STATE_DIR || path.resolve('.editor-local');
if (args[0] === '--state') {
  stateDir = path.resolve(args[1] || '');
  args.splice(0, 2);
}
const actions = { ack: 'acknowledged', propose: 'proposal', complete: 'completed', decline: 'declined', fail: 'failed' };

function fail(message) {
  process.stderr.write(`respond.mjs: ${message}\n`);
  process.exit(1);
}

const [id, action, ...rest] = args;
if (!id || !actions[action]) fail('usage: respond.mjs [--state DIR] <request-id> ack|propose|complete|decline|fail [options]');
if (!/^req-[0-9a-f-]{36}$/.test(id)) fail(`not a request id: ${id}`);
if (!fs.existsSync(path.join(stateDir, 'requests', `${id}.json`))) fail(`unknown request ${id} (state directory ${stateDir})`);

const options = {};
for (let i = 0; i < rest.length; i++) {
  const flag = rest[i];
  if (flag === '--stdin') options.stdin = true;
  else if (['--message', '--kind', '--model', '--file', '--markdown'].includes(flag) && i + 1 < rest.length)
    options[flag.slice(2)] = rest[++i];
  else fail(`unexpected argument ${flag}`);
}

const response = { requestId: id, status: actions[action], at: new Date().toISOString() };
if (options.message) response.message = options.message;
if (action === 'propose') {
  if (!['agent', 'mixed', 'reworded'].includes(options.kind)) fail('--kind must be agent, mixed or reworded');
  const markdown = options.stdin
    ? fs.readFileSync(0, 'utf8')
    : options.file
      ? fs.readFileSync(options.file, 'utf8')
      : options.markdown;
  if (typeof markdown !== 'string') fail('give the proposed Markdown with --file, --markdown or --stdin');
  response.proposal = { kind: options.kind, model: options.model || '', markdown };
} else if (action !== 'ack' && !options.message) fail('--message is required');

const dir = path.join(stateDir, 'responses');
fs.mkdirSync(dir, { recursive: true });
const name = `${id}.${Date.now()}-${randomBytes(4).toString('hex')}.json`;
const tmp = path.join(dir, `.${name}.tmp`);
fs.writeFileSync(tmp, `${JSON.stringify(response, null, 2)}\n`);
fs.renameSync(tmp, path.join(dir, name));
process.stdout.write(`Recorded ${response.status} for ${id}. The editor picks it up from ${path.join(dir, name)}.\n`);
