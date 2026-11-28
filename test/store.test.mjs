import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parsePost, revisionOf, SourceError } from '../src/markdown.mjs';
import { ConflictError, createStore, NotFoundError } from '../src/store.mjs';
import { clone, fixturePost, tempSite, typeOver } from './fixtures.mjs';

test('saves against the current revision and refuses stale or overlapping writes', async (t) => {
  const site = tempSite();
  t.after(site.cleanup);
  const store = createStore(site);
  const { revision, source } = store.read('fixture-post');
  const post = parsePost(source);

  const first = await store.save('fixture-post', { baseRevision: revision, doc: typeOver(post.body.doc, 'some', 'a few') });
  assert.equal(first.changed, true);
  assert.equal(first.revision, revisionOf(site.read()));
  assert.match(site.read(), /with <span data-author="human">a few<\/span> words/);
  assert.equal(store.isOwnRevision(first.revision), true);

  // Someone edits a different paragraph on disk; a save from the old base merges.
  site.write(site.read().replace('Last paragraph.', 'Last paragraph, edited by hand.'));
  const merged = await store.save('fixture-post', { baseRevision: first.revision, doc: typeOver(parsePost(store.source(first.revision)).body.doc, 'First', 'Opening') });
  assert.equal(merged.merged, true);
  assert.match(site.read(), /Opening<\/span> agent paragraph with <span data-author="human">a few/);
  assert.match(site.read(), /Last paragraph, edited by hand\./);

  // An external change to the same paragraph is a conflict; nothing is written.
  const before = site.read();
  const base = revisionOf(before);
  site.write(before.replace('Last paragraph, edited by hand.', 'Last paragraph, edited twice.'));
  const onDisk = site.read();
  await assert.rejects(
    store.save('fixture-post', { baseRevision: base, doc: typeOver(parsePost(before).body.doc, 'Last paragraph, edited by hand.', 'Mine.') }),
    (error) => error instanceof ConflictError && error.details.revision === revisionOf(onDisk)
  );
  assert.equal(site.read(), onDisk);

  // An explicit overwrite needs the revision the user saw in the conflict.
  await assert.rejects(store.save('fixture-post', { baseRevision: base, doc: parsePost(before).body.doc, force: 'sha256:0' }), ConflictError);
  await assert.rejects(store.save('fixture-post', { baseRevision: 'sha256:unknown', doc: parsePost(before).body.doc }), ConflictError);
});

test('concurrent saves are serialized and each sees the previous write', async (t) => {
  const site = tempSite();
  t.after(site.cleanup);
  const store = createStore(site);
  const { revision, source } = store.read('fixture-post');
  const doc = parsePost(source).body.doc;
  const results = await Promise.allSettled([
    store.save('fixture-post', { baseRevision: revision, doc: typeOver(doc, 'some', 'one') }),
    store.save('fixture-post', { baseRevision: revision, doc: typeOver(doc, 'some', 'two') }),
  ]);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].status, 'rejected');
  assert.ok(results[1].reason instanceof ConflictError);
  assert.match(site.read(), />one</);
});

test('only existing post files are reachable, and invalid posts are never written', async (t) => {
  const site = tempSite();
  t.after(site.cleanup);
  fs.writeFileSync(path.join(site.root, 'secret.md'), fixturePost);
  fs.symlinkSync(path.join(site.root, 'secret.md'), path.join(site.postsDir, 'linked.md'));
  const store = createStore(site);
  for (const slug of ['../secret', 'missing', 'linked', 'Fixture-Post', '', null, 'a/b'])
    assert.throws(() => store.read(slug), NotFoundError, String(slug));
  const { revision, source } = store.read('fixture-post');
  const post = parsePost(source);
  const title = clone(post.fields.title);
  title.content = [];
  await assert.rejects(store.save('fixture-post', { baseRevision: revision, fields: { title } }), /title cannot be empty/);
  assert.equal(site.read(), fixturePost);
  assert.deepEqual(store.slugs(), ['fixture-post']);
});

test('the site validator vets every write; a rejected post is never written', async (t) => {
  const site = tempSite();
  t.after(site.cleanup);
  const store = createStore({ ...site, validate: (file, source) => {
    if (source.includes('forbidden')) throw new Error(`${file}: forbidden word`);
  } });
  const { revision, source } = store.read('fixture-post');
  const post = parsePost(source);
  await assert.rejects(store.save('fixture-post', { baseRevision: revision, doc: typeOver(post.body.doc, 'Last', 'forbidden') }), (error) => error instanceof SourceError && /fixture-post.md: forbidden word/.test(error.message));
  assert.equal(site.read(), fixturePost);
  await store.save('fixture-post', { baseRevision: revision, doc: typeOver(post.body.doc, 'Last', 'Final') });
  assert.match(site.read(), /^<span data-author="human">Final<\/span> paragraph\.$/m);
});

test('a recovered draft can merge after the dev server restarts', async (t) => {
  const site = tempSite();
  t.after(site.cleanup);
  const first = createStore(site);
  const { revision, source } = first.read('fixture-post');
  site.write(site.read().replace('Last paragraph.', 'Last paragraph from disk.'));
  const restarted = createStore(site);
  const saved = await restarted.save('fixture-post', { baseRevision: revision, doc: typeOver(parsePost(source).body.doc, 'some', 'recovered') });
  assert.equal(saved.merged, true);
  assert.match(site.read(), /recovered/);
  assert.match(site.read(), /Last paragraph from disk/);
});

test('a long-lived draft retains its disk base beyond the in-memory history limit', async (t) => {
  const site = tempSite();
  t.after(site.cleanup);
  const store = createStore({ ...site, historySize: 2 });
  const base = store.read('fixture-post');
  for (let i = 0; i < 5; i++) {
    site.write(fixturePost.replace('Last paragraph.', `Last paragraph version ${i}.`));
    store.read('fixture-post');
  }
  const restarted = createStore({ ...site, historySize: 2 });
  const saved = await restarted.save('fixture-post', { baseRevision: base.revision, doc: typeOver(parsePost(base.source).body.doc, 'some', 'draft') });
  assert.equal(saved.merged, true);
  assert.match(site.read(), /version 4/);
  assert.match(site.read(), />draft<\/span>/);
});

test('an explicitly confirmed overwrite can recover an expired base and still checks the current revision', async (t) => {
  const site = tempSite();
  t.after(site.cleanup);
  const store = createStore(site);
  const base = store.read('fixture-post');
  site.write(fixturePost.replace('Last paragraph.', 'Last paragraph from disk.'));
  const current = store.read('fixture-post');
  const absent = `sha256:${'0'.repeat(64)}`;
  const doc = typeOver(parsePost(base.source).body.doc, 'some', 'recovered');
  await assert.rejects(store.save('fixture-post', { baseRevision: absent, doc }), /base revision has expired/);
  await assert.rejects(store.save('fixture-post', { baseRevision: absent, doc, force: base.revision }), /changed again/);
  await store.save('fixture-post', { baseRevision: absent, doc, force: current.revision });
  assert.match(site.read(), /recovered/);
  assert.doesNotMatch(site.read(), /from disk/);
});
