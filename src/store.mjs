// Post files the editor may read and write. Only `<postsDir>/<slug>.md` for
// slugs that already exist; every write is serialized, revision-checked,
// validated with the site's own `validate(file, source)`, and written atomically.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { diff3Merge } from 'node-diff3';
import { applyEdit, defaultFields, parsePost, revisionOf, SourceError } from './markdown.mjs';

export const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export class NotFoundError extends SourceError {}

export class ConflictError extends Error {
  constructor(message, details) {
    super(message);
    this.details = details;
  }
}

export function createStore({ postsDir, stateDir, validate = () => undefined, fields: fieldConfig = defaultFields, historySize = 64 }) {
  const realPosts = fs.realpathSync(postsDir);
  const history = new Map();
  const revisionsDir = path.join(stateDir, 'revisions');
  fs.mkdirSync(revisionsDir, { recursive: true });
  const revisionFile = (revision) => /^sha256:[a-f0-9]{64}$/.test(revision) ? path.join(revisionsDir, revision.slice(7) + '.md') : null;
  const remembered = (revision) => {
    if (history.has(revision)) return history.get(revision);
    const file = revisionFile(revision);
    if (!file || !fs.existsSync(file)) return undefined;
    const source = fs.readFileSync(file, 'utf8');
    return revisionOf(source) === revision ? source : undefined;
  };
  const own = new Map();
  let queue = Promise.resolve();
  const serialize = (task) => {
    const run = queue.then(task, task);
    queue = run.catch(() => undefined);
    return run;
  };
  const remember = (source) => {
    const revision = revisionOf(source);
    const file = revisionFile(revision);
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, source, { mode: 0o600 });
      // A tab-local draft may need this revision long after its last request.
      // Bound memory, not the on-disk bases needed to merge those drafts.
    }
    history.delete(revision);
    history.set(revision, source);
    while (history.size > historySize) history.delete(history.keys().next().value);
    return revision;
  };

  function file(slug) {
    if (typeof slug !== 'string' || !slugPattern.test(slug)) throw new NotFoundError('Unknown post');
    const target = path.join(realPosts, `${slug}.md`);
    let real;
    try {
      real = fs.realpathSync(target);
    } catch {
      throw new NotFoundError('Unknown post');
    }
    if (path.dirname(real) !== realPosts || !fs.statSync(real).isFile()) throw new NotFoundError('Unknown post');
    return real;
  }

  function read(slug) {
    const source = fs.readFileSync(file(slug), 'utf8');
    return { source, revision: remember(source) };
  }

  function write(slug, next) {
    const target = file(slug);
    try {
      validate(`${slug}.md`, next);
    } catch (error) {
      if (error instanceof SourceError) throw error;
      throw new SourceError(String(error?.message || error));
    }
    const tmpDir = path.join(stateDir, 'tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const tmp = path.join(tmpDir, `${slug}.${randomBytes(6).toString('hex')}.md`);
    fs.writeFileSync(tmp, next, { mode: fs.statSync(target).mode });
    fs.renameSync(tmp, target);
    const revision = remember(next);
    own.set(revision, Date.now());
    return revision;
  }

  // Only agent proposals accepted through the bridge may introduce new source.
  // The browser sends IDs, never raw artifact source. Keep accepted sources on
  // disk so a tab-local draft remains saveable after a dev-server restart.
  const acceptedDir = path.join(stateDir, 'accepted-rich');
  const acceptedFile = (slug) => {
    file(slug);
    return path.join(acceptedDir, `${slug}.json`);
  };
  function acceptedRich(slug) {
    const target = acceptedFile(slug);
    return new Map(fs.existsSync(target) ? JSON.parse(fs.readFileSync(target, 'utf8')) : []);
  }
  function acceptRich(slug, entries) {
    if (!entries.size) return;
    const merged = acceptedRich(slug);
    for (const [id, entry] of entries) merged.set(id, entry);
    fs.mkdirSync(acceptedDir, { recursive: true });
    const target = acceptedFile(slug);
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify([...merged]), { mode: 0o600 });
    fs.renameSync(tmp, target);
  }

  // Applies an editor save made against `baseRevision`. If the file changed
  // since, the edit is merged line-wise with the change on disk (diff3); any
  // overlap is a conflict and nothing is written.
  function save(slug, { baseRevision, doc, fields, force = null }) {
    return serialize(() => {
      const current = read(slug);
      if (force && force !== current.revision)
        throw new ConflictError('The file changed again before it could be overwritten', { revision: current.revision });
      const baseSource = current.revision === baseRevision ? current.source : remembered(baseRevision) ?? (force ? current.source : undefined);
      if (baseSource === undefined)
        throw new ConflictError('The draft’s base revision has expired. Keep a copy of your draft, then reload the file or explicitly overwrite its current revision', { revision: current.revision });
      const parsed = parsePost(baseSource, { fields: fieldConfig });
      parsed.body.rich = new Map([...acceptedRich(slug), ...parsed.body.rich]);
      const mine = applyEdit(parsed, { doc, fields }, fieldConfig);
      let next = mine;
      let merged = false;
      if (current.revision !== baseRevision) {
        if (force) {
          if (force !== current.revision)
            throw new ConflictError('The file changed again before it could be overwritten', { revision: current.revision });
        } else {
          const regions = diff3Merge(mine.split('\n'), baseSource.split('\n'), current.source.split('\n'));
          if (regions.some((region) => region.conflict))
            throw new ConflictError('Your edits overlap a change made to the file outside the editor', {
              revision: current.revision,
            });
          next = regions.flatMap((region) => region.ok).join('\n');
          merged = next !== mine;
        }
      }
      if (next === current.source) return { revision: current.revision, changed: false, merged };
      return { revision: write(slug, next), changed: true, merged };
    });
  }

  return {
    file,
    read,
    save,
    acceptRich,
    serialize,
    isOwnRevision: (revision) => own.has(revision),
    knows: (revision) => remembered(revision) !== undefined,
    source: remembered,
    slugs: () =>
      fs
        .readdirSync(realPosts)
        .filter((name) => name.endsWith('.md') && slugPattern.test(name.slice(0, -3)))
        .map((name) => name.slice(0, -3))
        .filter((slug) => {
          try {
            return Boolean(file(slug));
          } catch {
            return false;
          }
        }),
  };
}
