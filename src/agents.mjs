// Server-side delivery to a running agent session. The browser never sees
// sockets, credentials or command lines; it names a provider and a session id.
//
// - Claude Code: the documented per-session inbox socket
//   (https://code.claude.com/docs/en/cross-session-messaging). A registry file
//   is only trusted while its process is alive, in this pid namespace, and
//   started at the recorded time.
// - Codex: `codex queue --thread <uuid> --message <text>`, run with execFile
//   (argv, no shell). Exit 0 means Codex accepted it into the queue, not that
//   the session has read it.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const providers = ['claude', 'codex'];

export function parseDestination(value) {
  const match = String(value || '').match(/^(claude|codex):(.+)$/);
  if (!match || !uuid.test(match[2])) return null;
  return { provider: match[1], id: match[2].toLowerCase() };
}

// Destinations named by the dev server's own environment. H_EDITOR_AGENT is
// an explicit registration; CODEX_THREAD_ID / CLAUDE_CODE_SESSION_ID name the
// agent session whose shell started this server. Nothing is inferred from
// recently active chats.
export function environmentDestinations(env = process.env) {
  const found = [];
  const explicit = parseDestination(env.H_EDITOR_AGENT);
  if (explicit) found.push({ ...explicit, source: 'H_EDITOR_AGENT', explicit: true });
  if (uuid.test(env.CODEX_THREAD_ID || ''))
    found.push({ provider: 'codex', id: env.CODEX_THREAD_ID.toLowerCase(), source: 'CODEX_THREAD_ID of the dev-server process' });
  if (uuid.test(env.CLAUDE_CODE_SESSION_ID || ''))
    found.push({ provider: 'claude', id: env.CLAUDE_CODE_SESSION_ID.toLowerCase(), source: 'CLAUDE_CODE_SESSION_ID of the dev-server process' });
  return found;
}

// --- Claude Code --------------------------------------------------------------

export function claudeConfigDirs(env = process.env) {
  return [...new Set([env.CLAUDE_CONFIG_DIR, path.join(env.HOME || os.homedir(), '.claude')].filter(Boolean))];
}

function ownPidDomain() {
  try {
    const id = (fs.existsSync('/etc/machine-id') ? fs.readFileSync('/etc/machine-id', 'utf8') : fs.readFileSync('/var/lib/dbus/machine-id', 'utf8')).trim();
    const ns = fs.readlinkSync('/proc/self/ns/pid');
    return id && ns ? `linux:${id}:${ns}` : null;
  } catch {
    return null;
  }
}
function processStart(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(') ') + 2).split(' ')[19];
  } catch {
    return null;
  }
}
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// Returns the live session's inbox, or the reason none is usable.
export function findClaudeSession(sessionId, { env = process.env, system = {} } = {}) {
  const sys = { alive, processStart, ownPidDomain, ...system };
  const reasons = [];
  for (const dir of claudeConfigDirs(env)) {
    const sessions = path.join(dir, 'sessions');
    let files = [];
    try {
      files = fs.readdirSync(sessions).filter((f) => /^\d+\.json$/.test(f));
    } catch {
      continue;
    }
    for (const file of files) {
      let entry;
      try {
        entry = JSON.parse(fs.readFileSync(path.join(sessions, file), 'utf8'));
      } catch {
        continue;
      }
      if (String(entry.sessionId).toLowerCase() !== sessionId) continue;
      const pid = Number(file.slice(0, -5));
      const domain = sys.ownPidDomain();
      if (entry.pidDomain && domain && entry.pidDomain !== domain) {
        reasons.push(`registry ${file} is from another pid namespace`);
        continue;
      }
      if (!sys.alive(pid)) {
        reasons.push(`registry ${file} is stale (process ${pid} is not running)`);
        continue;
      }
      if (entry.procStart && sys.processStart(pid) !== null && sys.processStart(pid) !== String(entry.procStart)) {
        reasons.push(`registry ${file} is stale (pid ${pid} was reused)`);
        continue;
      }
      let socket = false;
      try {
        socket = fs.statSync(entry.messagingSocketPath).isSocket();
      } catch {
        socket = false;
      }
      if (!socket) {
        reasons.push(`session ${pid} has no inbox socket (Claude Code 2.1.224+ is required)`);
        continue;
      }
      return {
        ok: true,
        pid,
        socket: entry.messagingSocketPath,
        name: entry.name || null,
        cwd: entry.cwd || null,
        status: entry.status || null,
        version: entry.version || null,
      };
    }
  }
  return { ok: false, reason: reasons.at(-1) || `no Claude Code session ${sessionId} is registered in ${claudeConfigDirs(env).join(' or ')}` };
}

// One NDJSON frame, then EOF; resolves once the socket closes cleanly.
export function postToInbox(socketPath, content, { timeout = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('Claude inbox socket timed out'));
    }, timeout);
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(new Error(`Claude inbox socket refused the message: ${error.code || error.message}`));
    });
    socket.on('connect', () => {
      socket.end(`${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`);
    });
    socket.on('close', (hadError) => {
      clearTimeout(timer);
      if (!hadError) resolve();
    });
    socket.resume();
  });
}

// --- Codex ----------------------------------------------------------------------

export const codexHome = (env = process.env) => env.CODEX_HOME || path.join(env.HOME || os.homedir(), '.codex');

// The thread's rollout file shows it exists locally; it says nothing about
// whether a client currently has it open.
export function findCodexThread(threadId, { env = process.env } = {}) {
  const root = path.join(codexHome(env), 'sessions');
  const suffix = `-${threadId}.jsonl`;
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => b.name.localeCompare(a.name));
    } catch {
      return null;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && depth < 3) {
        const found = walk(full, depth + 1);
        if (found) return found;
      } else if (entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith(suffix)) return full;
    }
    return null;
  };
  const file = walk(root, 0);
  if (!file) return { ok: false, reason: `no Codex thread ${threadId} under ${root}` };
  let meta = {};
  try {
    const fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(65536);
    const n = fs.readSync(fd, buffer, 0, buffer.length, 0);
    fs.closeSync(fd);
    meta = JSON.parse(buffer.subarray(0, n).toString('utf8').split('\n')[0])?.payload || {};
  } catch {
    meta = {};
  }
  if (meta.parent_thread_id) return { ok: false, reason: `${threadId} is a subagent thread` };
  return { ok: true, file, cwd: meta.cwd || null, originator: meta.originator || null };
}

export function codexQueue(threadId, content, { env = process.env, bin = env.H_EDITOR_CODEX_BIN || 'codex', run = execFile, timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = run(
      bin,
      ['queue', '--thread', threadId, '--message', content],
      { env: { ...env, CODEX_HOME: codexHome(env) }, timeout, maxBuffer: 1 << 20 },
      (error, stdout, stderr) => {
        if (error) reject(new Error(`codex queue failed: ${(stderr || error.message).toString().trim().slice(0, 300)}`));
        else resolve({ output: String(stdout).trim().slice(0, 300), messageId: String(stdout).match(/Queued message (\S+)/)?.[1] || null });
      }
    );
    child?.stdin?.end();
  });
}

// --- Adapter facade -------------------------------------------------------------

// `check` validates a destination without sending anything. `deliver` returns
// the transport state: `delivered` (Claude inbox accepted the frame) or
// `queued` (Codex accepted it into its queue). Neither means the agent read it;
// only a response from the agent sets `acknowledged` or `completed`.
export function createAdapters(options = {}) {
  return {
    async check({ provider, id }) {
      if (provider === 'claude') {
        const found = findClaudeSession(id, options);
        return found.ok
          ? { ok: true, detail: `Live Claude Code session${found.name ? ` “${found.name}”` : ''} (pid ${found.pid}${found.version ? `, v${found.version}` : ''}) has an inbox socket` }
          : { ok: false, detail: found.reason };
      }
      if (provider === 'codex') {
        const found = findCodexThread(id, options);
        return found.ok
          ? { ok: true, detail: `Codex thread found locally${found.originator ? ` (${found.originator})` : ''}; queue delivery is not confirmed until the agent responds` }
          : { ok: false, detail: found.reason };
      }
      return { ok: false, detail: 'Unknown provider' };
    },
    async deliver({ provider, id }, content) {
      if (provider === 'claude') {
        const found = findClaudeSession(id, options);
        if (!found.ok) throw new Error(found.reason);
        await postToInbox(found.socket, content);
        return { transport: 'delivered', detail: `Accepted by the inbox socket of pid ${found.pid}` };
      }
      if (provider === 'codex') {
        const result = await (options.codexQueue || codexQueue)(id, content, options);
        return { transport: 'queued', detail: result.output || 'Accepted by codex queue', messageId: result.messageId };
      }
      throw new Error('Unknown provider');
    },
  };
}
