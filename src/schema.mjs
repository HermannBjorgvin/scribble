// Editor schema shared by the dev server (validation, Markdown mapping) and the
// browser editor. Only Tiptap's official extension points are used: extended
// node/mark attributes, custom nodes and marks, and node views injected through
// options by the browser client.
import { Mark, Node, mergeAttributes } from '@tiptap/core';
import { Document } from '@tiptap/extension-document';
import { Paragraph } from '@tiptap/extension-paragraph';
import { Text } from '@tiptap/extension-text';
import { Heading } from '@tiptap/extension-heading';
import { Bold } from '@tiptap/extension-bold';
import { Italic } from '@tiptap/extension-italic';
import { Code } from '@tiptap/extension-code';
import { Strike } from '@tiptap/extension-strike';
import { Link } from '@tiptap/extension-link';
import { HardBreak } from '@tiptap/extension-hard-break';
import { Blockquote } from '@tiptap/extension-blockquote';
import { BulletList, OrderedList, ListItem } from '@tiptap/extension-list';

export const authorshipKinds = ['human', 'reworded', 'mixed', 'agent'];
// Default disclosure wording; sites pass their own through the `labels`
// integration option.
export const defaultLabels = {
  human: 'Written by a human · verbatim',
  reworded: 'Reworded by agent',
  mixed: 'Agent-written with human input',
  agent: 'Written by an agent',
};
export const provenanceLabel = (kind, model, labels = defaultLabels) =>
  `${labels[kind] ?? kind}${kind !== 'human' && model ? ` · Model: ${model}` : ''}`;

const hidden = (fallback) => ({ default: fallback, rendered: false });

// Every editor text node carries an explicit authorship mark. The Markdown
// serializer omits spans that match the inherited container/post authorship.
export const Authorship = Mark.create({
  name: 'authorship',
  priority: 1000,
  inclusive: false,
  addOptions() {
    return { labels: defaultLabels };
  },
  addAttributes() {
    return {
      kind: {
        default: 'human',
        parseHTML: (el) => el.getAttribute('data-provenance-kind') || el.getAttribute('data-author'),
        renderHTML: () => ({}),
      },
      model: {
        default: '',
        parseHTML: (el) => el.getAttribute('data-model') || '',
        renderHTML: () => ({}),
      },
    };
  },
  parseHTML() {
    return [
      {
        tag: 'span[data-provenance-kind]',
        getAttrs: (el) => (authorshipKinds.includes(el.getAttribute('data-provenance-kind')) ? null : false),
      },
    ];
  },
  renderHTML({ mark }) {
    const { kind, model } = mark.attrs;
    return [
      'span',
      {
        class: `authored authored-${kind}`,
        'data-provenance': provenanceLabel(kind, model, this.options.labels),
        'data-provenance-kind': kind,
        ...(kind !== 'human' && model ? { 'data-model': model } : {}),
      },
      0,
    ];
  },
});

// Tiptap can insert an unmarked hard break. Markdown parsing gives it the
// surrounding authorship, even though there are no words to attribute.
// Compare breaks without this derived mark, retaining links and formatting.
export function comparableBreak(node) {
  if (node.type !== 'hardBreak' || !node.marks) return node;
  const result = { ...node, marks: node.marks.filter((mark) => mark.type !== 'authorship') };
  if (!result.marks.length) delete result.marks;
  return result;
}

// Markdown soft line breaks keep hard-wrapped source lines byte-identical.
export const SoftBreak = Node.create({
  name: 'softBreak',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: false,
  parseHTML: () => [{ tag: 'span.md-softbreak' }],
  renderHTML: () => ['span', { class: 'md-softbreak' }, ' '],
  renderText: () => ' ',
});

// `::: kind model` authorship containers.
export const AuthorshipSection = Node.create({
  name: 'authorshipSection',
  group: 'block',
  content: 'block+',
  defining: true,
  addOptions: () => ({ nodeView: null }),
  addAttributes() {
    return {
      kind: { default: 'mixed', renderHTML: (a) => ({ 'data-author': a.kind }) },
      model: { default: '', renderHTML: (a) => ({ 'data-model': a.model }) },
      fence: hidden(null),
    };
  },
  parseHTML: () => [{ tag: 'div[data-author]', getAttrs: (el) => ({ kind: el.dataset.author, model: el.dataset.model || '' }) }],
  renderHTML: ({ HTMLAttributes }) => ['div', HTMLAttributes, 0],
  addNodeView() {
    return this.options.nodeView;
  },
});

// Rendered-intact artifacts (Mermaid, figures, raw HTML, comments, rules,
// code). The source stays on the server keyed by `srcId`; the editor can only
// keep them, and the agent changes them in the Markdown source.
export const RichBlock = Node.create({
  name: 'richBlock',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: false,
  addOptions: () => ({ nodeView: null }),
  addAttributes() {
    return {
      srcId: { default: null, renderHTML: (a) => ({ 'data-rich-block': a.srcId }) },
      kind: hidden('html'),
      label: hidden(''),
    };
  },
  parseHTML: () => [{ tag: 'div[data-rich-block]' }],
  renderHTML: ({ HTMLAttributes }) => ['div', mergeAttributes(HTMLAttributes, { class: 'editor-rich' })],
  addNodeView() {
    return this.options.nodeView;
  },
});

const withMarkup = (extension, fallback) =>
  extension.extend({
    addAttributes() {
      return { ...this.parent?.(), markup: hidden(fallback) };
    },
  });

const SourceHeading = Heading.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      id: { default: null, parseHTML: (el) => el.id || null, renderHTML: (a) => (a.id ? { id: a.id } : {}) },
    };
  },
}).configure({ levels: [1, 2, 3, 4, 5, 6] });

const listAttrs = (fallback) =>
  function () {
    return {
      ...this.parent?.(),
      bullet: hidden(fallback),
      tight: { default: true, renderHTML: (a) => (a.tight ? { 'data-tight': 'true' } : {}) },
    };
  };

// Inline code combines with authorship, links and emphasis, as in Markdown
// (Tiptap's default Code mark excludes every other mark).
const SourceCode = Code.extend({ excludes: '' });

export const SourceLink = Link.extend({
  inclusive: false,
  addAttributes() {
    return {
      href: { default: null },
      title: { default: null },
      markup: hidden(null),
    };
  },
}).configure({ openOnClick: false, autolink: false, linkOnPaste: false, HTMLAttributes: { target: null, rel: null, class: null } });

export function bodyExtensions({ sectionView = null, richView = null, labels = defaultLabels } = {}) {
  return [
    Document,
    Paragraph,
    Text,
    SourceHeading,
    Blockquote,
    BulletList.extend({ addAttributes: listAttrs('-') }),
    OrderedList.extend({ addAttributes: listAttrs('.') }),
    ListItem,
    HardBreak,
    SoftBreak,
    Authorship.configure({ labels }),
    SourceLink,
    withMarkup(Bold, '**'),
    withMarkup(Italic, '*'),
    withMarkup(Strike, 's'),
    SourceCode,
    AuthorshipSection.configure({ nodeView: sectionView }),
    RichBlock.configure({ nodeView: richView }),
  ];
}

// Frontmatter fields (title, description, cover caption) are single inline
// documents. `formatting` allows Markdown inline marks (description only).
export function fieldExtensions({ formatting = false, labels = defaultLabels } = {}) {
  const InlineDoc = Node.create({ name: 'doc', topNode: true, content: 'inline*' });
  return [
    InlineDoc,
    Text,
    Authorship.configure({ labels }),
    ...(formatting
      ? [SoftBreak, SourceLink, withMarkup(Bold, '**'), withMarkup(Italic, '*'), withMarkup(Strike, 's'), SourceCode]
      : []),
  ];
}
