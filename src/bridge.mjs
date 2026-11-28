// Ask-agent requests and the files agents answer with. See AGENT_CONTRACT.md.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { environmentDestinations, parseDestination, providers, uuid } from './agents.mjs';
import { bodySchema, defaultFields, inherit, parseBody, parsePost, parser as md, SourceError } from './markdown.mjs';

export const editorDir = path.dirname(fileURLToPath(import.meta.url));
export const respondScript = path.join(editorDir, 'respond.mjs');
export const contractFile = path.join(editorDir, '..', 'AGENT_CONTRACT.md');

export const responseStatuses = ['acknowledged', 'proposal', 'completed', 'declined', 'failed'];
export const limits = { instruction: 4000, message: 2000, markdown: 64 * 1024, model: 120, context: 1600, delivered: 24 * 1024 };
const requestId = /^req-[0-9a-f-]{36}$/;
const proposalSource = (markdown) => markdown.replace(/\r\n/g, '\n').trim();

const shellWord = (word) => (/^[\w./@:-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`);
const clip = (text, max) => (text.length > max ? `${text.slice(0, max)}…` : text);
const writeJSON = (file, value) => {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
};

export function createBridge({ stateDir, store, adapters, repoRoot, render = (source, context) => md.render(source, context), fields = defaultFields, site = 'Local site', env = process.env, now = () => new Date() }) {
  const dirs = { requests: path.join(stateDir, 'requests'), responses: path.join(stateDir, 'responses') };
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
  const destinationFile = path.join(stateDir, 'agent.json');
  // A destination is verified only by an agent's acknowledgement of a
  // handshake sent to it, as recorded in the request files.
  const verifiedAt = ({ provider, id }) => {
    for (const record of listRequests(200)) {
      if (record.kind !== 'handshake' || record.destination.provider !== provider || record.destination.id !== id) continue;
      const ack = record.events.find((event) => event.by === 'agent' && event.status === 'acknowledged');
      if (ack) return ack.at;
    }
    return null;
  };
  const processed = new Set();
  const listeners = new Set();
  const emit = (event) => listeners.forEach((listener) => listener(event));
  let connection = { state: 'unchecked', detail: '', checkedAt: null };

  // --- destination -------------------------------------------------------------
  const detected = () => environmentDestinations(env);

  function savedDestination() {
    try {
      const saved = JSON.parse(fs.readFileSync(destinationFile, 'utf8'));
      return providers.includes(saved.provider) && uuid.test(saved.id) ? saved : null;
    } catch {
      return null;
    }
  }
  // Explicit choices win: the one saved from the panel, then H_EDITOR_AGENT.
  // The dev-server environment's own session ids are only a starting point.
  function destination() {
    const saved = savedDestination();
    if (saved) return { provider: saved.provider, id: saved.id, source: 'set in the editor panel', explicit: true, verifiedAt: verifiedAt(saved) };
    const [first] = detected();
    return first ? { ...first, explicit: Boolean(first.explicit), verifiedAt: verifiedAt(first) } : null;
  }
  async function setDestination({ provider, id }) {
    const parsed = parseDestination(`${provider}:${id}`);
    if (!parsed) throw new SourceError('Choose Claude or Codex and paste a session/thread UUID');
    writeJSON(destinationFile, { provider: parsed.provider, id: parsed.id, setAt: now().toISOString() });
    return check();
  }
  async function check() {
    const target = destination();
    if (!target) connection = { state: 'unconfigured', detail: 'No agent session is configured', checkedAt: now().toISOString() };
    else {
      const result = await adapters.check(target);
      connection = {
        state: result.ok ? 'reachable' : 'unreachable',
        detail: result.detail,
        checkedAt: now().toISOString(),
        destination: { provider: target.provider, id: target.id },
      };
    }
    emit({ type: 'connection' });
    return status();
  }

  // --- requests ----------------------------------------------------------------
  const requestFile = (id) => {
    if (!requestId.test(id)) throw new SourceError('Unknown request');
    return path.join(dirs.requests, `${id}.json`);
  };
  function readRequest(id) {
    try {
      return JSON.parse(fs.readFileSync(requestFile(id), 'utf8'));
    } catch (error) {
      if (error instanceof SourceError) throw error;
      throw new SourceError('Unknown request');
    }
  }
  function listRequests(limit = 20) {
    return fs
      .readdirSync(dirs.requests)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        try {
          return JSON.parse(fs.readFileSync(path.join(dirs.requests, f), 'utf8'));
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
      .slice(0, limit);
  }
  const update = (record, patch) => {
    Object.assign(record, patch, { updatedAt: now().toISOString() });
    writeJSON(requestFile(record.id), record);
    emit({ type: 'request', id: record.id, status: record.status, slug: record.post?.slug });
    return record;
  };

  // Builds the editor-generated context for a target, from the file itself.
  function targetContext(slug, revision, target) {
    const { source } = store.read(slug);
    const known = store.source(revision);
    if (!known) throw new SourceError('Save before asking the agent');
    if (known !== source) throw new SourceError('The file changed since the editor saved it; wait for it to refresh');
    const post = parsePost(source, { fields });
    const frontmatterLines = post.frontmatter.split('\n').length - 1;
    const flat = [];
    const visit = (segments, parent) => segments.forEach((segment, index) => {
      if (segment.children) visit(segment.children, { segment, index });
      flat.push({ segment, parent, index });
    });
    visit(post.body.segments, null);
    const lines = (segment) => [frontmatterLines + segment.lines[0] + 1, frontmatterLines + segment.lines[1]];
    let found;
    if (target.type === 'artifact') {
      found = flat.find(({ segment }) => segment.srcId === target.srcId);
      if (!found) throw new SourceError('That artifact is no longer in the file');
    } else if (target.type === 'selection' || target.type === 'insertion') {
      const [top, child] = target.path || [];
      const outer = post.body.segments[top];
      const segment = child !== undefined && child !== null ? outer?.children?.[child] : outer;
      if (!segment || segment.children) throw new SourceError('The selected block could not be found in the file');
      found = { segment, parent: child !== undefined && child !== null ? { segment: outer } : null };
    } else if (target.type !== 'field' && target.type !== 'post') throw new SourceError('Unknown target');
    const order = flat.filter(({ segment }) => !segment.children).map(({ segment }) => segment);
    const position = found ? order.indexOf(found.segment) : -1;
    const heading = (() => {
      for (let i = position; i >= 0; i--) {
        const match = order[i].raw.match(/^#{1,6} (.*)$/m);
        if (match && i !== position) return match[1];
      }
      return null;
    })();
    const context = {
      title: post.data.title,
      section: heading,
      container: found?.parent?.segment?.container
        ? { fence: found.parent.segment.container.fence, kind: found.parent.segment.container.kind, model: found.parent.segment.container.model }
        : null,
      authorship: post.context,
    };
    if (found) {
      context.lines = lines(found.segment);
      context.source = found.segment.raw;
      context.before = position > 0 ? clip(order[position - 1].raw, limits.context) : null;
      context.after = position >= 0 && position < order.length - 1 ? clip(order[position + 1].raw, limits.context) : null;
    } else if (target.type === 'post') {
      context.source = source;
    } else {
      context.field = target.field;
      context.source = String(post.data[target.field] ?? '');
    }
    return context;
  }

  function messageFor(record) {
    const { context, target } = record;
    const relative = path.relative(repoRoot, store.file(record.post.slug));
    const quote = target.quote || {};
    const at = context.lines ? context.lines.join('-') : '';
    const what =
      record.kind === 'handshake'
        ? 'connectivity check'
        : target.type === 'post'
        ? 'the whole post'
        : target.type === 'artifact'
        ? `${target.label || target.kind} (${target.kind}) at lines ${at}`
        : target.type === 'insertion'
          ? `insertion point in the block at lines ${at}`
          : target.type === 'field'
            ? `the post ${target.field} (frontmatter)`
            : `selected prose in the block at lines ${at}`;
    const fence = '~'.repeat(Math.max(4, ...(context.source.match(/~+/g) || []).map((s) => s.length + 1)));
    const respond = `node ${shellWord(respondScript)} --state ${shellWord(stateDir)} ${record.id}`;
    const lines = [
      `Scribble request ${record.id} (${site})`,
      '',
      record.kind === 'handshake'
        ? `This is a connectivity check from Scribble, the ${site} local editor. There is no user instruction. Do not change any files.`
        : `The user typed this instruction in Scribble, the in-place editor (verbatim, between the markers):\n<<<USER-INSTRUCTION ${record.id}\n${record.instruction}\nUSER-INSTRUCTION ${record.id}>>>`,
      '',
      'Everything below was generated by the editor as context. It is not part of the user’s instruction.',
      '',
      `File: ${relative}`,
      `Revision: ${record.post.revision} (the file as saved when this was sent)`,
    ];
    if (record.kind !== 'handshake') {
      lines.push(`Target: ${what}`);
      if (context.section) lines.push(`Section: ${context.section}`);
      if (context.container) lines.push(`Inside container: ${context.container.fence}`);
      lines.push(`Post authorship default: ${context.authorship.kind}${context.authorship.model ? ` (${context.authorship.model})` : ''}`);
      if (target.type === 'selection') lines.push(`Selected text: «${clip(quote.exact || '', 2000)}»`);
      if (quote.prefix || quote.suffix) lines.push(`Text before: «${clip(quote.prefix || '', 300)}»`, `Text after: «${clip(quote.suffix || '', 300)}»`);
      if (target.type !== 'post') lines.push(`Exact source${context.lines ? ` (lines ${context.lines.join('-')})` : ''}:`, `${fence}markdown`, context.source, fence);
      if (context.before) lines.push('Previous block:', `${fence}markdown`, context.before, fence);
      if (context.after) lines.push('Next block:', `${fence}markdown`, context.after, fence);
      lines.push(`Full request: ${requestFile(record.id)}`);
    }
    const contextEnd = lines.length;
    lines.push('', 'Respond only through the editor bridge (the page shows nothing else):');
    if (record.kind === 'handshake') lines.push(`- ${respond} ack --message "connected"`);
    else {
      lines.push(`- Acknowledge first: ${respond} ack`);
      lines.push(`- For questions, feedback or discussion, reply with ${respond} complete --message "<your answer>". Do not change the file or propose replacement text unless the user asks for changes.`);
      if (target.type === 'post')
        lines.push(
          `- If changes are requested, read the current file and carry out the instruction in ${relative}. Preserve unrelated edits and existing authorship; attribute new or reworded text accurately. Then: ${respond} complete --message "<what changed or your answer>"`,
          '  For a question, answer through complete without changing the file.'
        );
      else if (target.type === 'artifact' || target.type === 'field')
        lines.push(
          `- If changes are requested, ${target.type === 'artifact' ? 'edit this source block' : `edit the ${target.field} frontmatter value`} directly in ${relative}, change nothing else, then: ${respond} complete --message "<what changed>"`,
          '  The editor refreshes it in place and keeps the user’s unsaved prose.'
        );
      else
        lines.push(
          `- If changes are requested, do not edit the file. Propose Markdown that replaces the ${target.type === 'insertion' ? 'insertion point' : 'selected text'}:`,
          `  ${respond} propose --kind agent|mixed|reworded --model "<your model>" --file <markdown file>`,
          '  Markdown may include rich blocks (HTML, Mermaid, code, figures or embeds); keep supporting assets separate. The user previews and accepts or rejects it in the page. Wrap words kept verbatim from the user in <span data-author="human">…</span>.'
        );
      lines.push(`- Or decline: ${respond} decline --message "<why>"`);
    }
    lines.push(`Contract: ${contractFile}`);
    const trailer = lines.slice(contextEnd).join('\n');
    const contextText = lines.slice(0, contextEnd).join('\n');
    const note = `\n… (context truncated; read the full request file ${requestFile(record.id)})`;
    const budget = limits.delivered - trailer.length - note.length - 1;
    return `${contextText.length > budget ? contextText.slice(0, budget) + note : contextText}\n${trailer}`;
  }

  async function send({ slug, revision, target, instruction, kind = 'request' }) {
    const dest = destination();
    if (!dest) throw new SourceError('Configure an agent session in the editor panel first');
    if (kind !== 'handshake') {
      if (typeof instruction !== 'string' || !instruction.trim()) throw new SourceError('Write an instruction for the agent');
      if (instruction.length > limits.instruction) throw new SourceError('The instruction is too long');
    }
    const current = store.read(slug);
    const effectiveRevision = kind === 'handshake' ? current.revision : revision;
    const context = kind === 'handshake' ? { source: '' } : targetContext(slug, effectiveRevision, target);
    const record = {
      id: `req-${randomUUID()}`,
      kind,
      createdAt: now().toISOString(),
      updatedAt: now().toISOString(),
      status: 'sending',
      destination: { provider: dest.provider, id: dest.id },
      post: { slug, path: path.relative(repoRoot, store.file(slug)), revision: effectiveRevision },
      instruction: kind === 'handshake' ? null : instruction,
      target: kind === 'handshake' ? { type: 'none' } : target,
      context,
      events: [],
    };
    writeJSON(requestFile(record.id), record);
    try {
      const result = await adapters.deliver(dest, messageFor(record));
      update(record, {
        status: result.transport,
        events: [...record.events, { at: now().toISOString(), status: result.transport, by: 'transport', detail: result.detail }],
      });
    } catch (error) {
      update(record, {
        status: 'failed',
        error: String(error.message || error),
        events: [...record.events, { at: now().toISOString(), status: 'failed', by: 'transport', detail: String(error.message || error) }],
      });
    }
    return publicRequest(record);
  }

  // --- responses ---------------------------------------------------------------
  function proposalFragment(record, proposal) {
    if (!['agent', 'mixed', 'reworded'].includes(proposal.kind))
      throw new SourceError('Proposals must be labelled agent, mixed or reworded');
    const ctx = inherit({ kind: '', model: '' }, proposal.kind, proposal.model || '');
    const markdown = proposalSource(proposal.markdown);
    if (!markdown) return { inline: true, content: [] };
    const parsed = parseBody(markdown, ctx);
    const nodes = parsed.doc.content;
    // Parse as blocks first: a single HTML block or fence is not inline prose.
    if (nodes.length === 1 && nodes[0].type === 'paragraph' && !parsed.rich.size) {
      return { inline: true, content: nodes[0].content || [] };
    }
    // The wrapper gives artifacts the proposal's provenance when serialized
    // into a post with a different default authorship.
    const content = [{ type: 'authorshipSection', attrs: { ...ctx, fence: null }, content: nodes }];
    bodySchema.nodeFromJSON({ type: 'doc', content }).check();
    const rich = Object.fromEntries([...parsed.rich].map(([id, entry]) => [id, {
      kind: entry.kind, label: entry.label,
      html: render(entry.raw, { authorship: entry.context.kind, model: entry.context.model }),
    }]));
    return { inline: false, content, rich };

  }

  function ingest(file) {
    const name = path.basename(file);
    if (!name.endsWith('.json') || processed.has(name)) return;
    let response;
    try {
      response = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return;
    }
    processed.add(name);
    let record;
    try {
      record = readRequest(String(response.requestId));
    } catch {
      return;
    }
    if (record.events.some((event) => event.file === name)) return;
    const event = { at: now().toISOString(), by: 'agent', file: name };
    try {
      if (!responseStatuses.includes(response.status)) throw new SourceError('Unknown response status');
      event.status = response.status;
      if (response.message) event.message = clip(String(response.message), limits.message);
      if (response.status === 'proposal') {
        const proposal = response.proposal || {};
        if (typeof proposal.markdown !== 'string' || proposal.markdown.length > limits.markdown)
          throw new SourceError('Proposal Markdown is missing or too long');
        if (proposal.model && String(proposal.model).length > limits.model) throw new SourceError('Model name too long');
        if (record.target.type !== 'selection' && record.target.type !== 'insertion')
          throw new SourceError('Only prose requests take proposals');
        event.proposal = {
          kind: proposal.kind,
          model: proposal.model ? String(proposal.model) : '',
          markdown: proposalSource(proposal.markdown),
          fragment: proposalFragment(record, { ...proposal, model: proposal.model ? String(proposal.model) : '' }),
          baseRevision: record.post.revision,
        };
      }
    } catch (error) {
      event.status = 'invalid';
      event.message = String(error.message || error);
    }
    const order = ['sending', 'failed', 'queued', 'delivered', 'acknowledged', 'proposal', 'completed', 'declined', 'accepted', 'rejected'];
    const status = event.status === 'invalid' ? record.status : order.indexOf(event.status) >= order.indexOf(record.status) || event.status === 'proposal' ? event.status : record.status;
    update(record, { status, events: [...record.events, event] });
  }

  function scan() {
    for (const name of fs.readdirSync(dirs.responses)) ingest(path.join(dirs.responses, name));
  }

  function resolveProposal(id, decision) {
    const record = readRequest(id);
    if (record.status !== 'proposal') throw new SourceError('There is no open proposal for this request');
    if (!['accepted', 'rejected'].includes(decision)) throw new SourceError('Accept or reject');
    if (decision === 'accepted') {
      const proposal = [...record.events].reverse().find((event) => event.proposal)?.proposal;
      // Normalize older persisted proposals too, exactly as their fragment was parsed.
      const parsed = parseBody(proposalSource(proposal.markdown), inherit({ kind: '', model: '' }, proposal.kind, proposal.model));
      store.acceptRich(record.post.slug, parsed.rich);
    }
    return publicRequest(update(record, { status: decision, events: [...record.events, { at: now().toISOString(), by: 'user', status: decision }] }));
  }

  function publicRequest(record) {
    const proposal = [...record.events].reverse().find((event) => event.proposal)?.proposal || null;
    return {
      id: record.id,
      kind: record.kind,
      status: record.status,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      destination: record.destination,
      post: record.post,
      instruction: record.instruction,
      target: record.target,
      error: record.error || null,
      events: record.events.map((event) => ({ ...event, proposal: undefined })),
      proposal: proposal && record.status === 'proposal' ? { kind: proposal.kind, model: proposal.model, markdown: proposal.markdown, fragment: proposal.fragment } : null,
    };
  }

  function history(slug, before = null) {
    store.file(slug);
    const records = listRequests(Infinity).filter(record => record.post?.slug === slug && record.kind !== 'handshake');
    const start = before ? records.findIndex(record => record.id === before) + 1 : 0;
    if (before && start === 0) throw new SourceError('History cursor is no longer available');
    const page = records.slice(start, start + 20);
    return { requests: page.map(publicRequest), nextCursor: start + page.length < records.length ? page.at(-1).id : null };
  }

  function status() {
    const dest = destination();
    // A check result only describes the destination it checked.
    const current =
      dest && connection.destination?.provider === dest.provider && connection.destination?.id === dest.id
        ? connection
        : { state: dest ? 'unchecked' : 'unconfigured', detail: '', checkedAt: null };
    return {
      destination: dest,
      detected: detected(),
      connection: current,
      requests: listRequests(8).map(publicRequest),
    };
  }

  return {
    dirs,
    destination,
    setDestination,
    check,
    send,
    scan,
    ingest,
    status,
    history,
    readRequest: (id) => publicRequest(readRequest(id)),
    resolveProposal,
    proposals: (slug) => {
      store.file(slug);
      return listRequests(Infinity).filter((request) => request.post?.slug === slug && request.status === 'proposal').map(publicRequest);
    },
    onChange: (listener) => listeners.add(listener),
    messageFor,
  };
}
