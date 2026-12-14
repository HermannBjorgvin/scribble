import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyEdit,
  bodySchema,
  parsePost,
  SourceError,
} from '../src/markdown.mjs';

const fixture = `---
title: "Fixture post"
titleAuthorship: human
description: "A <span data-author=\\"human\\">human</span> deck."
date: "2026-01-02"
draft: true
authorship: agent
model: GPT-6
---

First agent paragraph with some words.

::: reworded GPT-6 (editing)

<span data-author="human">Kept verbatim</span>, then reworded words.

\`\`\`mermaid A diagram
flowchart TD
  A --> B
\`\`\`

:::

<figure data-author="agent" data-model="claude-opus-5-5">
  <img src="./assets/x.png" alt="x" />
  <figcaption>Caption.</figcaption>
</figure>

Last paragraph.
`;

const json = (value) => JSON.parse(JSON.stringify(value));
const textNodes = (node, out = []) => {
  if (node.type === 'text') out.push(node);
  for (const child of node.content || []) textNodes(child, out);
  return out;
};
// Replaces `word` in the first text node containing it, labelling only the
// typed replacement as human (what the editor's input rule does).
function typeOver(doc, word, replacement) {
  const next = json(doc);
  const visit = (node) => {
    if (!node.content) return false;
    for (let i = 0; i < node.content.length; i++) {
      const child = node.content[i];
      if (child.type === 'text' && child.text.includes(word)) {
        const [before, after] = [child.text.slice(0, child.text.indexOf(word)), child.text.slice(child.text.indexOf(word) + word.length)];
        const marks = child.marks.filter((m) => m.type !== 'authorship');
        node.content.splice(
          i,
          1,
          ...[
            before && { ...child, text: before },
            { type: 'text', text: replacement, marks: [{ type: 'authorship', attrs: { kind: 'human', model: '' } }, ...marks] },
            after && { ...child, text: after },
          ].filter(Boolean)
        );
        return true;
      }
      if (visit(child)) return true;
    }
    return false;
  };
  assert.ok(visit(next), `${word} not found`);
  return next;
}
const lines = (text) => text.split('\n');
function changedLines(a, b) {
  const x = lines(a);
  const y = lines(b);
  assert.equal(x.length, y.length, 'line count changed');
  return x.flatMap((line, i) => (line === y[i] ? [] : [i]));
}

test('typing over one word marks only that word human and touches only its paragraph', () => {
  const post = parsePost(fixture);
  const out = applyEdit(post, { doc: typeOver(post.body.doc, 'some', 'a few') });
  assert.deepEqual(changedLines(fixture, out), [10]);
  assert.equal(lines(out)[10], 'First agent paragraph with <span data-author="human">a few</span> words.');
});

test('edits inside a container keep existing spans, the container fence and artifacts', () => {
  const post = parsePost(fixture);
  const out = applyEdit(post, { doc: typeOver(post.body.doc, 'reworded words', 'my own words') });
  assert.deepEqual(changedLines(fixture, out), [14]);
  assert.equal(lines(out)[14], '<span data-author="human">Kept verbatim</span>, then <span data-author="human">my own words</span>.');
});

test('moving a paragraph keeps the bytes of every block', () => {
  const post = parsePost(fixture);
  const doc = json(post.body.doc);
  const last = doc.content.pop();
  doc.content.unshift(last);
  const out = applyEdit(post, { doc });
  assert.ok(out.includes('---\n\nLast paragraph.\n\nFirst agent paragraph with some words.\n\n::: reworded GPT-6 (editing)'));
  assert.ok(out.includes('<figure data-author="agent" data-model="claude-opus-5-5">\n  <img src="./assets/x.png" alt="x" />\n  <figcaption>Caption.</figcaption>\n</figure>\n'));
  assert.ok(out.includes('```mermaid A diagram\nflowchart TD\n  A --> B\n```'));
  // Moved agent text stays agent-labelled even where the context changes.
  const moved = parsePost(out).body.doc.content[0];
  assert.equal(textNodes(moved)[0].marks[0].attrs.kind, 'agent');
});

test('formatting and authorship corrections are marks, not relabelling', () => {
  const post = parsePost(fixture);
  const doc = json(post.body.doc);
  const [node] = textNodes(doc.content[0]);
  const [a, b, c] = ['First agent ', 'paragraph', ' with some words.'];
  doc.content[0].content = [
    { ...node, text: a },
    { ...node, text: b, marks: [{ type: 'authorship', attrs: { kind: 'mixed', model: 'GPT-6' } }, { type: 'bold', attrs: { markup: '**' } }] },
    { ...node, text: c },
  ];
  const out = applyEdit(post, { doc });
  assert.equal(lines(out)[10], 'First agent <span data-author="mixed" data-model="GPT-6">**paragraph**</span> with some words.');
});

test('literal Markdown characters are escaped only when they would change meaning', () => {
  const post = parsePost(fixture);
  const plain = applyEdit(post, { doc: typeOver(post.body.doc, 'some', 'snake_case 2 * 3') });
  assert.match(lines(plain)[10], /snake_case 2 \* 3/);
  const emph = applyEdit(post, { doc: typeOver(post.body.doc, 'some', '*not emphasis*') });
  assert.match(lines(emph)[10], /\\\*not emphasis\\\*/);
  assert.equal(textNodes(parsePost(emph).body.doc.content[0]).map((n) => n.text).join(''), 'First agent paragraph with *not emphasis* words.');
});

test('new, emptied and removed blocks', () => {
  const post = parsePost(fixture);
  const doc = json(post.body.doc);
  doc.content.splice(1, 0, { type: 'paragraph' }, { type: 'paragraph', content: [{ type: 'text', text: 'New line.', marks: [{ type: 'authorship', attrs: { kind: 'human', model: '' } }] }] });
  const added = applyEdit(post, { doc });
  assert.ok(added.includes('First agent paragraph with some words.\n\n<span data-author="human">New line.</span>\n\n::: reworded'));
  const removed = json(post.body.doc);
  removed.content.splice(1, 1); // the whole container
  const out = applyEdit(post, { doc: removed });
  assert.ok(!out.includes(':::'));
  assert.ok(out.includes('First agent paragraph with some words.\n\n<figure'));
});

test('the editor cannot write artifact source it did not receive', () => {
  const post = parsePost(fixture);
  const doc = json(post.body.doc);
  doc.content.push({ type: 'richBlock', attrs: { srcId: 'ffffffffffffffff', kind: 'html', label: '' } });
  assert.throws(() => applyEdit(post, { doc }), SourceError);
  assert.throws(() => applyEdit(post, { doc: { type: 'doc', content: [{ type: 'script' }] } }));
});

test('frontmatter edits change only their lines', () => {
  const post = parsePost(fixture);
  const title = json(post.fields.title);
  title.content[0].text = 'Renamed post';
  const out = applyEdit(post, { fields: { title } });
  assert.deepEqual(changedLines(fixture, out), [1]);
  assert.equal(lines(out)[1], 'title: "Renamed post"');

  const mixedTitle = json(post.fields.title);
  mixedTitle.content.push({ type: 'text', text: '!', marks: [{ type: 'authorship', attrs: { kind: 'agent', model: 'GPT-6' } }] });
  assert.throws(() => applyEdit(post, { fields: { title: mixedTitle } }), /one authorship/);

  const agentTitle = json(post.fields.title);
  agentTitle.content[0].marks[0].attrs = { kind: 'agent', model: 'GPT-6' };
  const relabelled = applyEdit(post, { fields: { title: agentTitle } });
  assert.match(relabelled, /titleAuthorship: "agent"\ntitleModel: "GPT-6"\n/);

  const description = json(post.fields.description);
  description.content.at(-1).text = ' deck, edited.';
  const deck = applyEdit(post, { fields: { description } });
  assert.equal(lines(deck)[3], 'description: "A <span data-author=\\"human\\">human</span> deck, edited."');
  assert.equal(bodySchema.nodeFromJSON(post.body.doc).childCount, 4);
});

test('two Shift+Enter breaks followed by a link survive saving and draft recovery', async () => {
  const { recoveryDocument } = await import('../src/client/document.js');
  const post = parsePost(fixture);
  const doc = structuredClone(post.body.doc);
  const paragraph = doc.content[1].content[0];
  const human = { type: 'authorship', attrs: { kind: 'human', model: '' } };
  const link = { type: 'link', attrs: { href: 'https://astro.build/', title: null, markup: null } };
  paragraph.content = [
    { type: 'text', text: 'First line.', marks: [human] },
    { type: 'hardBreak' },
    { type: 'hardBreak' },
    { type: 'text', text: 'Built with ', marks: [human] },
    { type: 'text', text: 'Astro', marks: [human, link] },
  ];
  const saved = applyEdit(post, { doc });
  assert.ok(saved.includes('[Astro](https://astro.build/)'));
  const reopened = parsePost(saved);
  assert.equal(reopened.body.unsupported.length, 0);
  const recover = (block) => bodySchema.nodeFromJSON(recoveryDocument(block));
  const after = reopened.body.doc.content[1].content[0];
  assert.ok(recover(paragraph).eq(recover(after)));
  assert.equal(applyEdit(reopened, { doc: reopened.body.doc }), saved);
  after.content.at(-1).marks.find((mark) => mark.type === 'authorship').attrs.kind = 'agent';
  assert.ok(!recover(paragraph).eq(recover(after)));
});
