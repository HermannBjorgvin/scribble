// Test fixtures: temporary post directories, never the real posts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const fixturePost = `---
title: "Fixture post"
titleAuthorship: human
description: "A fixture deck."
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

<figure class="resume-replay" data-author="mixed" data-model="GPT-6">
  <iframe data-resume-replay src="./assets/index.html" title="Replay" height="300"></iframe>
</figure>

Last paragraph.
`;

export function tempSite(posts = { 'fixture-post': fixturePost }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'h-editor-'));
  const postsDir = path.join(root, 'posts');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(postsDir);
  fs.mkdirSync(stateDir);
  for (const [slug, source] of Object.entries(posts)) fs.writeFileSync(path.join(postsDir, `${slug}.md`), source);
  return {
    root,
    postsDir,
    stateDir,
    read: (slug = 'fixture-post') => fs.readFileSync(path.join(postsDir, `${slug}.md`), 'utf8'),
    write: (source, slug = 'fixture-post') => fs.writeFileSync(path.join(postsDir, `${slug}.md`), source),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

export const clone = (value) => JSON.parse(JSON.stringify(value));

// Replaces `word` in the first text node containing it with human text.
export function typeOver(doc, word, replacement) {
  const next = clone(doc);
  const visit = (node) => {
    if (!node.content) return false;
    for (let i = 0; i < node.content.length; i++) {
      const child = node.content[i];
      if (child.type === 'text' && child.text.includes(word)) {
        const at = child.text.indexOf(word);
        const marks = child.marks.filter((m) => m.type !== 'authorship');
        node.content.splice(
          i,
          1,
          ...[
            at > 0 && { ...child, text: child.text.slice(0, at) },
            { type: 'text', text: replacement, marks: [{ type: 'authorship', attrs: { kind: 'human', model: '' } }, ...marks] },
            at + word.length < child.text.length && { ...child, text: child.text.slice(at + word.length) },
          ].filter(Boolean)
        );
        return true;
      }
      if (visit(child)) return true;
    }
    return false;
  };
  if (!visit(next)) throw new Error(`${word} not found`);
  return next;
}
