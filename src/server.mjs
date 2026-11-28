// Dev-server side of the in-place editor. The integration imports this only
// for `astro dev`; builds never load it.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createAdapters } from './agents.mjs';
import { createBridge } from './bridge.mjs';
import { defaultFields, editorModel, parsePost, SourceError } from './markdown.mjs';
import { defaultLabels } from './schema.mjs';
import { ConflictError, createStore, NotFoundError } from './store.mjs';
import { createSubmissions } from './submissions.mjs';

export const apiPrefix = '/__editor/api';
const maxBody = 2 * 1024 * 1024;
const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

const allowedHost = (host, port) =>
  [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`].includes(String(host || '').toLowerCase());

// Rejects anything that is not a same-origin request from a page this dev
// server served: loopback peer, our Host, our Origin, and the page token.
// `/session` hands out the token, so it needs no token but does require the
// browser's own statement that the request is same-origin.
export function guard(req, token, { session = false } = {}) {
  if (!loopback.has(req.socket.remoteAddress)) throw new HttpError(403, 'Editor requests must come from this machine');
  const port = req.socket.localPort;
  if (!allowedHost(req.headers.host, port)) throw new HttpError(403, 'Unexpected Host header');
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin') throw new HttpError(403, 'Cross-site request refused');
  if (session && site !== 'same-origin') throw new HttpError(403, 'The editor session is only available to its own pages');
  const origin = req.headers.origin;
  if (req.method !== 'GET' && origin !== `http://${req.headers.host}`) throw new HttpError(403, 'Cross-origin request refused');
  if (req.method === 'GET' && origin && origin !== `http://${req.headers.host}`) throw new HttpError(403, 'Cross-origin request refused');
  if (session) return;
  const given = Buffer.from(String(req.headers['x-h-editor-token'] || ''));
  const expected = Buffer.from(token);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new HttpError(401, 'Editor token missing or expired; reload the page');
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    if (!/^application\/json\b/.test(req.headers['content-type'] || '')) return reject(new HttpError(415, 'Expected JSON'));
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      // Past the limit the rest is discarded, so the 413 can still be sent.
      if (size <= maxBody) chunks.push(chunk);
      else if (chunks.length) {
        chunks.length = 0;
        reject(new HttpError(413, 'Request too large'));
      }
    });
    req.on('end', () => {
      if (size > maxBody) return reject(new HttpError(413, 'Request too large'));
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(new HttpError(400, 'Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

export function createEditorApi({ store, bridge, token, fields = defaultFields, render, root, refreshContent }) {
  const fieldNames = fields.map((field) => field.name);
  const submissions = createSubmissions(path.join(path.dirname(bridge.dirs.requests), 'submissions'), (error) => ({
    status: error instanceof ConflictError ? 409 : error instanceof SourceError ? 422 : error.status || 500,
    body: { error: error.message, ...error.details },
  }));
  const routes = {
    'GET /session': () => ({ token }),
    'POST /preview': async () => {
      // Explicitly refresh loaders for clean previews. After a collection save,
      // the client waits for Astro's native reload: this hook may be a no-op
      // while Astro is reloading its content configuration.
      await refreshContent?.({});
      return { ready: true };
    },
    'GET /post': ({ query }) => {
      const slug = query.get('slug');
      const { source } = store.read(slug);
      return editorModel(parsePost(source, { fields }), { slug, path: path.relative(root, store.file(slug)), render });
    },
    'POST /save': async ({ body }) => {
      const { slug, baseRevision, doc = null, fields: edited = {}, force = null } = body;
      if (typeof baseRevision !== 'string') throw new HttpError(400, 'baseRevision is required');
      if (!edited || typeof edited !== 'object' || Object.keys(edited).some((key) => !fieldNames.includes(key)))
        throw new HttpError(400, 'Unknown field');
      return store.save(slug, { baseRevision, doc, fields: edited, force });
    },
    'GET /agent': () => bridge.status(),
    'GET /agent/requests': ({ query }) => bridge.history(query.get('slug'), query.get('before')),
    'GET /agent/proposals': ({ query }) => bridge.proposals(query.get('slug')),
    'POST /agent/destination': ({ body }) => bridge.setDestination(body),
    'POST /agent/check': () => bridge.check(),
    'POST /agent/handshake': ({ body }) => bridge.send({ slug: body.slug, kind: 'handshake' }),
    'GET /agent/submission': ({ query }) => {
      const slug = query.get('slug');
      store.file(slug);
      return submissions.read(query.get('id'), slug);
    },
    'POST /agent/ask': async ({ body }) => {
      if (body.submissionId) {
        store.file(body.slug);
        const { submissionId, ...request } = body;
        return submissions.run(submissionId, body.slug, () => routes['POST /agent/ask']({ body: request }));
      }
      const { slug, revision, target, instruction } = body;
      if (!target || typeof target !== 'object') throw new HttpError(400, 'target is required');
      const clean = {
        type: String(target.type),
        path: Array.isArray(target.path) ? target.path.slice(0, 2).map((n) => (n === null ? null : Number(n))) : undefined,
        srcId: target.srcId ? String(target.srcId).slice(0, 32) : undefined,
        kind: target.kind ? String(target.kind).slice(0, 32) : undefined,
        label: target.label ? String(target.label).slice(0, 200) : undefined,
        field: fieldNames.includes(target.field) ? target.field : undefined,
        quote: target.quote
          ? {
              exact: String(target.quote.exact || '').slice(0, 8000),
              prefix: String(target.quote.prefix || '').slice(0, 400),
              suffix: String(target.quote.suffix || '').slice(0, 400),
            }
          : undefined,
        inline: Boolean(target.inline),
      };
      if (body.save) {
        if (typeof instruction !== 'string' || !instruction.trim()) throw new SourceError('Write an instruction for the agent');
        if (!bridge.status().destination) throw new SourceError('Connect an agent session before sending');
        if (body.save.slug !== slug) throw new HttpError(400, 'Save and request must name the same post');
        const saved = await routes['POST /save']({ body: body.save });
        if (saved.merged) return { saved, reviewRequired: true, message: clean.type === 'post'
          ? 'Saved with changes from disk. Review the post before sending again; nothing was sent'
          : 'Saved with changes from disk. Review the text and select the request target again; nothing was sent' };
        try {
          const request = await bridge.send({ slug, revision: saved.revision, target: clean, instruction });
          return { ...request, saved };
        } catch (error) {
          // Saving succeeded even if the target changed before delivery.
          return { saved, reviewRequired: true, message: `Saved, but not sent: ${error.message}` };
        }
      }
      return bridge.send({ slug, revision, target: clean, instruction });
    },
    'GET /agent/request': ({ query }) => bridge.readRequest(String(query.get('id'))),
    'POST /agent/proposal': ({ body }) => bridge.resolveProposal(String(body.id), body.decision),
  };
  return async function editorApi(req, res) {
    const send = (status, value) => {
      res.statusCode = status;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.end(JSON.stringify(value));
    };
    try {
      const url = new URL(req.url, 'http://editor.invalid');
      guard(req, token, { session: req.method === 'GET' && url.pathname === '/session' });
      const route = routes[`${req.method} ${url.pathname}`];
      if (!route) throw new HttpError(404, 'Not found');
      const body = req.method === 'POST' ? await readBody(req) : null;
      send(200, await route({ query: url.searchParams, body }));
    } catch (error) {
      if (error instanceof HttpError) send(error.status, { error: error.message, details: error.details });
      else if (error instanceof NotFoundError) send(404, { error: error.message });
      else if (error instanceof ConflictError) send(409, { error: error.message, conflict: true, ...error.details });
      else if (error instanceof SourceError) send(422, { error: error.message, details: error.details });
      else send(500, { error: 'Editor server error', detail: String(error?.message || error) });
    }
  };
}

// Wires the editor into Astro's dev server (`astro:server:setup`).
// The source event also supports sites without collections. Collection sites
// keep Astro's native reloads; the client checkpoints its local draft.
export function attachEditor(server, options, { logger, refreshContent, env = process.env } = {}) {
  const { root, postsDir, stateDir, repoRoot, fields, render, validate, site, reloadOn } = options;
  const token = randomBytes(24).toString('base64url');
  fs.mkdirSync(stateDir, { recursive: true });
  const store = createStore({ postsDir, stateDir, validate, fields });
  const bridge = createBridge({ stateDir, store, adapters: createAdapters({ env }), repoRoot, fields, render, site, env });
  bridge.onChange((event) => server.hot.send('h-editor:agent', event));
  server.middlewares.use(apiPrefix, createEditorApi({ store, bridge, token, fields, render, root, refreshContent }));
  server.watcher.add([postsDir, ...reloadOn, bridge.dirs.responses]);
  bridge.scan();
  bridge.check().catch(() => undefined);

  const inside = (dir, file) => file === dir || file.startsWith(dir + path.sep);
  let timer;
  const pending = new Set();
  const flush = () => {
    const files = [...pending];
    pending.clear();
    for (const file of files) {
      const relative = path.relative(postsDir, file);
      if (!relative.startsWith('..') && /^[a-z0-9-]+\.md$/.test(relative)) {
        const slug = relative.slice(0, -3);
        let revision = null;
        try {
          revision = store.read(slug).revision;
        } catch {
          revision = null;
        }
        server.hot.send('h-editor:source', { slug, revision, own: revision ? store.isOwnRevision(revision) : false });
      } else server.hot.send('h-editor:reload', { reason: 'content', file: path.relative(root, file) });
    }
  };
  const onFile = (event, file) => {
    if (!['add', 'change', 'unlink'].includes(event)) return;
    if (inside(bridge.dirs.responses, file)) {
      if (event !== 'unlink') bridge.ingest(file);
      return;
    }
    if (inside(postsDir, file) || reloadOn.some((dir) => inside(dir, file))) {
      pending.add(file);
      clearTimeout(timer);
      timer = setTimeout(flush, 120);
    }
  };
  server.watcher.on('all', onFile);
  server.httpServer?.once('close', () => { clearTimeout(timer); server.watcher.off('all', onFile); });
  logger?.info(`in-place editor on ${apiPrefix}; agent state in ${path.relative(root, stateDir) || '.'}`);
  return { store, bridge };
}

export { defaultLabels };
