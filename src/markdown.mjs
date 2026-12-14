// Source-aware mapping between post Markdown and the editor document.
//
// The Markdown file stays the source of truth. A post body is split into
// block segments (paragraphs, headings, lists, `::: authorship` containers,
// and rendered-intact artifacts). Prose segments become editor nodes only when
// serializing them reproduces their source byte for byte; everything else is a
// `richBlock` whose source never leaves the server. Saving keeps the exact
// bytes (and blank-line gaps) of every segment the editor did not change.
import { createHash } from 'node:crypto';
import matter from 'gray-matter';
import MarkdownIt from 'markdown-it';
import container from 'markdown-it-container';
import { getSchema } from '@tiptap/core';
import { lineOffsets, lineSlice, segmentLines, segmentTree, sourceId } from './segments.mjs';
import { authorshipKinds, bodyExtensions, comparableBreak, fieldExtensions } from './schema.mjs';

// The authorship Markdown dialect: CommonMark with raw HTML and linkify,
// `::: human|reworded|mixed|agent [MODEL]` containers, and
// `<span data-author="…" data-model="…">` inline spans. A site renders it
// however it likes, but its markdown-it must tokenize it the same way
// (`html: true`, `linkify: true`, a container named `authorship`).
export const authorshipPattern = /^(human|reworded|mixed|agent)(?:\s+.*)?$/;
export const parser = new MarkdownIt({ html: true, linkify: true }).use(container, 'authorship', {
  validate: (info) => authorshipPattern.test(info.trim()),
});
const md = parser;

export const bodySchema = getSchema(bodyExtensions());
export const titleSchema = getSchema(fieldExtensions());
export const richFieldSchema = getSchema(fieldExtensions({ formatting: true }));

export const revisionOf = (source) => `sha256:${createHash('sha256').update(source).digest('hex')}`;

export class SourceError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.details = details;
  }
}

const markOrder = ['authorship', 'link', 'bold', 'italic', 'strike', 'code'];
const containerFence = /^(:{3,})[ \t]*(human|reworded|mixed|agent)(?:[ \t]+(.*?))?[ \t]*$/;

// Effective authorship of a container or span, as the site renderer resolves it.
export function inherit(context, kind, model) {
  if (!authorshipKinds.includes(kind)) throw new SourceError(`Unknown authorship: ${kind}`);
  if (kind === 'human') return { kind, model: '' };
  return { kind, model: model || (kind === context.kind ? context.model : '') };
}
const sameAuthorship = (a, b) => a.kind === b.kind && (a.kind === 'human' || a.model === b.model);

// ---------------------------------------------------------------------------
// Markdown -> editor JSON

const spanOpen = /^<span data-author="(human|reworded|mixed|agent)"(?: data-model="([^"<>]*)")?>$/;
const decodeAttr = (value) =>
  value.replace(/&(quot|amp|lt|gt|#39);/g, (_, e) => ({ quot: '"', amp: '&', lt: '<', gt: '>', '#39': "'" })[e]);

export function inlineJSON(children, context) {
  const authors = [context];
  const marks = new Map();
  const out = [];
  const current = () => [
    { type: 'authorship', attrs: { ...authors.at(-1) } },
    ...markOrder.slice(1).flatMap((name) => (marks.get(name)?.length ? [marks.get(name).at(-1)] : [])),
  ];
  const push = (name, mark) => marks.set(name, [...(marks.get(name) || []), mark]);
  const pop = (name) => {
    if (!marks.get(name)?.length) throw new SourceError(`Unbalanced ${name}`);
    marks.get(name).pop();
  };
  for (const token of children) {
    switch (token.type) {
      case 'text':
        if (token.content) out.push({ type: 'text', text: token.content, marks: current() });
        break;
      case 'softbreak':
        out.push({ type: 'softBreak', marks: current() });
        break;
      case 'hardbreak':
        out.push({ type: 'hardBreak', marks: current() });
        break;
      case 'code_inline':
        out.push({ type: 'text', text: token.content, marks: [...current(), { type: 'code' }] });
        break;
      case 'strong_open':
        push('bold', { type: 'bold', attrs: { markup: token.markup } });
        break;
      case 'strong_close':
        pop('bold');
        break;
      case 'em_open':
        push('italic', { type: 'italic', attrs: { markup: token.markup } });
        break;
      case 'em_close':
        pop('italic');
        break;
      case 's_open':
        push('strike', { type: 'strike', attrs: { markup: '~~' } });
        break;
      case 's_close':
        pop('strike');
        break;
      case 'link_open':
        push('link', {
          type: 'link',
          attrs: {
            href: token.attrGet('href'),
            title: token.attrGet('title') || null,
            markup: token.markup === 'linkify' || token.markup === 'autolink' ? token.markup : null,
          },
        });
        break;
      case 'link_close':
        pop('link');
        break;
      case 'html_inline': {
        const html = token.content;
        const span = html.match(spanOpen);
        if (span) authors.push(inherit(authors.at(-1), span[1], span[2] && decodeAttr(span[2])));
        else if (html === '</span>') {
          if (authors.length < 2) throw new SourceError('Unbalanced </span>');
          authors.pop();
        } else if (html === '<s>') push('strike', { type: 'strike', attrs: { markup: 's' } });
        else if (html === '</s>') pop('strike');
        else throw new SourceError(`Inline HTML is not editable as prose: ${html}`);
        break;
      }
      default:
        throw new SourceError(`Inline ${token.type} is not editable as prose`);
    }
  }
  if (authors.length !== 1 || [...marks.values()].some((m) => m.length))
    throw new SourceError('Unclosed inline markup');
  return out;
}

function blockJSON(tokens, start, end, context) {
  const token = tokens[start];
  const inlineAt = (i) => {
    if (tokens[i]?.type !== 'inline') throw new SourceError('Expected inline content');
    return inlineJSON(tokens[i].children, context);
  };
  const withContent = (node, content) => (content.length ? { ...node, content } : node);
  switch (token.type) {
    case 'paragraph_open':
      return withContent({ type: 'paragraph' }, inlineAt(start + 1));
    case 'heading_open':
      if (token.markup !== '#'.repeat(Number(token.tag.slice(1))))
        throw new SourceError('Setext headings are not editable as prose');
      return withContent({ type: 'heading', attrs: { level: Number(token.tag.slice(1)) } }, inlineAt(start + 1));
    case 'bullet_list_open':
    case 'ordered_list_open': {
      const items = [];
      let tight = true;
      for (let i = start + 1; i < end; i++) {
        if (tokens[i].type !== 'list_item_open') continue;
        let close = i + 1;
        while (!(tokens[close].type === 'list_item_close' && tokens[close].level === tokens[i].level)) close++;
        const content = childrenJSON(tokens, i + 1, close, context);
        for (let j = i + 1; j < close; j++)
          if (tokens[j].type === 'paragraph_open' && tokens[j].level === tokens[i].level + 1 && !tokens[j].hidden) tight = false;
        items.push({ type: 'listItem', content });
        i = close;
      }
      if (token.type === 'bullet_list_open')
        return { type: 'bulletList', attrs: { bullet: token.markup, tight }, content: items };
      return {
        type: 'orderedList',
        attrs: { start: Number(token.attrGet('start') || 1), bullet: token.markup, tight, type: null },
        content: items,
      };
    }
    case 'blockquote_open':
      return { type: 'blockquote', content: childrenJSON(tokens, start + 1, end, context) };
    default:
      throw new SourceError(`${token.type} is not editable as prose`);
  }
}

function childrenJSON(tokens, from, to, context) {
  return segmentTree(tokens, from, to).map(({ start, end }) => blockJSON(tokens, start, end, context));
}

function richLabel(token, raw) {
  if (token.type === 'fence') {
    const [lang, ...label] = token.info.trim().split(/\s+/);
    return lang === 'mermaid' ? `Diagram: ${label.join(' ') || 'Mermaid'}` : `Code${lang ? ` (${lang})` : ''}`;
  }
  if (token.type === 'hr') return 'Section break';
  if (token.type === 'html_block') {
    if (/^\s*<!--/.test(raw)) return 'Source comment';
    const caption = raw.match(/<figcaption[^>]*>([\s\S]*?)<\/figcaption>/)?.[1];
    const title = raw.match(/\btitle="([^"]+)"/)?.[1];
    const alt = raw.match(/\balt="([^"]+)"/)?.[1];
    const text = (caption || title || alt || '').replace(/<[^>]+>/g, '').trim();
    const tag = raw.match(/^\s*<([a-z][a-z0-9-]*)/i)?.[1]?.toLowerCase() || 'html';
    const name = tag === 'figure' ? (/<iframe/.test(raw) ? 'Embed' : 'Figure') : `HTML <${tag}>`;
    return text ? `${name}: ${text.length > 80 ? `${text.slice(0, 77)}…` : text}` : name;
  }
  return 'Source block';
}
const richKind = (token, raw) =>
  token.type === 'fence'
    ? token.info.trim().split(/\s/)[0] === 'mermaid'
      ? 'mermaid'
      : 'code'
    : token.type === 'html_block'
      ? /^\s*<!--/.test(raw)
        ? 'comment'
        : /^\s*<figure/.test(raw)
          ? 'figure'
          : 'html'
      : token.type === 'hr'
        ? 'hr'
        : 'source';

const strip = (json) => JSON.stringify(json, (key, value) => (key === 'id' ? undefined : value));
export function canonicalKey(schema, json) {
  return strip(schema.nodeFromJSON(json).toJSON());
}

function headingIds(nodes, ids = new Map()) {
  for (const node of nodes) {
    if (node.type === 'heading' && (node.attrs.level === 2 || node.attrs.level === 3)) {
      const text = (node.content || []).map((n) => (n.type === 'text' ? n.text : ' ')).join('');
      const base =
        text.toLowerCase().normalize('NFKD').replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-') || 'section';
      const count = (ids.get(base) || 0) + 1;
      ids.set(base, count);
      node.attrs.id = count === 1 ? base : `${base}-${count}`;
    }
    if (node.content && node.type !== 'paragraph' && node.type !== 'heading') headingIds(node.content, ids);
  }
}

// Parses a post body into segments (with exact raw source) and editor JSON.
export function parseBody(body, context, { check = true } = {}) {
  const env = {};
  const tokens = md.parse(body, env);
  const offsets = lineOffsets(body);
  const rich = new Map();
  const unsupported = [];
  const build = (segments, ctx) =>
    segments.map(({ token, start, end, children }) => {
      const [first, mapped] = children ? token.map : segmentLines(body, offsets, token.map);
      let last = mapped;
      // markdown-it-container ends its map before the closing fence line.
      if (children && last < offsets.length && /^:{3,}[ \t]*$/.test(lineSlice(body, offsets, last, last + 1))) last++;
      const raw = lineSlice(body, offsets, first, last);
      const segment = { raw, lines: [first, last] };
      if (children) {
        const fence = lineSlice(body, offsets, first, first + 1);
        const closing = lineSlice(body, offsets, last - 1, last);
        const [, , kind, model = ''] = fence.match(containerFence) || [];
        const inner = inherit(ctx, kind, model);
        const closed = /^:{3,}[ \t]*$/.test(closing) && last - 1 > first;
        segment.container = {
          fence,
          closing: closed ? closing : null,
          kind,
          model,
          // Raw text between the fence lines and the first/last child.
          contentStart: offsets[first + 1] ?? body.length,
          contentEnd: closed ? offsets[last - 1] : body.length,
        };
        segment.children = build(children, inner);
        segment.json = {
          type: 'authorshipSection',
          attrs: { kind, model, fence },
          content: segment.children.map((child) => child.json),
        };
      } else {
        try {
          if (['fence', 'html_block', 'hr', 'code_block'].includes(token.type))
            throw new SourceError('artifact');
          const json = blockJSON(tokens, start, end, ctx);
          if (check) {
            const node = bodySchema.nodeFromJSON(json);
            minimalMarkdown(node, ctx);
            segment.exact = serializeBlock(node, ctx) === raw;
          }
          segment.json = json;
        } catch (error) {
          if (!(error instanceof SourceError)) throw error;
          const srcId = sourceId(raw);
          const kind = richKind(token, raw);
          if (error.message !== 'artifact') unsupported.push({ lines: [first + 1, last], reason: error.message });
          rich.set(srcId, {
            srcId,
            kind: error.message === 'artifact' ? kind : 'source',
            label: error.message === 'artifact' ? richLabel(token, raw) : 'Markdown that is not editable as prose',
            raw,
            context: ctx,
            lines: [first, last],
          });
          segment.json = { type: 'richBlock', attrs: { srcId, kind: rich.get(srcId).kind, label: rich.get(srcId).label } };
          segment.srcId = srcId;
        }
      }
      return segment;
    });
  const segments = build(segmentTree(tokens), context);
  const doc = { type: 'doc', content: segments.map((s) => s.json) };
  if (!doc.content.length) doc.content.push({ type: 'paragraph' });
  headingIds(doc.content);
  const first = segments[0];
  const last = segments.at(-1);
  return {
    body,
    offsets,
    segments,
    rich,
    unsupported,
    doc,
    lead: first ? body.slice(0, offsets[first.lines[0]]) : '',
    tail: last ? body.slice(endOffset(offsets, body, last.lines[1])) : body,
  };
}
const endOffset = (offsets, body, line) => (line < offsets.length ? offsets[line] - 1 : body.length);

// ---------------------------------------------------------------------------
// Editor JSON -> Markdown

const escapeAttr = (value) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function escapeText(text, escape, atLineStart) {
  if (!escape) return text;
  let out = text.replace(/[\\`*_[\]<>~|]/g, '\\$&').replace(/&(?=#?[a-zA-Z0-9]+;)/g, '&amp;');
  if (atLineStart) out = out.replace(/^(\s*)(\d+)([.)])/, '$1$2\\$3').replace(/^(\s*)([#+=-])/, '$1\\$2');
  return out;
}

function markOpen(mark, context) {
  switch (mark.type.name) {
    case 'authorship': {
      const { kind, model } = mark.attrs;
      return `<span data-author="${kind}"${kind !== 'human' && model && !(kind === context.kind && model === context.model) ? ` data-model="${escapeAttr(model)}"` : ''}>`;
    }
    case 'link':
      return mark.attrs.markup === 'linkify' ? '' : mark.attrs.markup === 'autolink' ? '<' : '[';
    case 'bold':
    case 'italic':
      return mark.attrs.markup;
    case 'strike':
      return mark.attrs.markup === 's' ? '<s>' : '~~';
    default:
      return '';
  }
}
function markClose(mark) {
  switch (mark.type.name) {
    case 'authorship':
      return '</span>';
    case 'link': {
      if (mark.attrs.markup === 'linkify') return '';
      if (mark.attrs.markup === 'autolink') return '>';
      const href = /[\s()<>]/.test(mark.attrs.href || '') ? `<${mark.attrs.href}>` : mark.attrs.href || '';
      return `](${href}${mark.attrs.title ? ` "${mark.attrs.title.replace(/"/g, '\\"')}"` : ''})`;
    }
    case 'bold':
    case 'italic':
      return mark.attrs.markup;
    case 'strike':
      return mark.attrs.markup === 's' ? '</s>' : '~~';
    default:
      return '';
  }
}

// Serializes inline content. Authorship marks that equal the inherited
// context are implied; marks spanning more nodes are opened first so source
// nesting such as `<span>… <s>…</s> …</span>` is reproduced.
export function serializeInline(fragment, context, { escape = null, indent = '' } = {}) {
  const nodes = [];
  fragment.forEach((node) => nodes.push(node));
  const effective = (node) =>
    node.marks.filter(
      (mark) =>
        mark.type.name !== 'code' &&
        !(mark.type.name === 'authorship' && sameAuthorship(mark.attrs, context))
    );
  const extent = (index, mark) => {
    let n = 0;
    while (index + n < nodes.length && mark.isInSet(effective(nodes[index + n]))) n++;
    return n;
  };
  let out = '';
  let lineStart = true;
  const active = [];
  nodes.forEach((node, index) => {
    const marks = effective(node);
    let keep = 0;
    while (keep < active.length && active[keep].isInSet(marks)) keep++;
    while (active.length > keep) out += markClose(active.pop());
    const opening = marks
      .filter((mark) => !mark.isInSet(active))
      .sort((a, b) => extent(index, b) - extent(index, a) || markOrder.indexOf(a.type.name) - markOrder.indexOf(b.type.name));
    for (const mark of opening) {
      out += markOpen(mark, context);
      active.push(mark);
      if (markOpen(mark, context)) lineStart = false;
    }
    if (node.type.name === 'softBreak') {
      out += `\n${indent}`;
      lineStart = true;
    } else if (node.type.name === 'hardBreak') {
      out += `\\\n${indent}`;
      lineStart = true;
    } else if (node.isText) {
      if (node.marks.some((mark) => mark.type.name === 'code')) {
        const longest = Math.max(0, ...(node.text.match(/`+/g) || []).map((s) => s.length));
        const fence = '`'.repeat(longest + 1);
        const pad = /^`|`$|^ .* $/.test(node.text) ? ' ' : '';
        out += `${fence}${pad}${node.text}${pad}${fence}`;
      } else out += escapeText(node.text, escape === 'all' || Boolean(escape?.has(node)), lineStart);
      lineStart = false;
    } else throw new SourceError(`Unsupported inline node ${node.type.name}`);
  });
  while (active.length) out += markClose(active.pop());
  return out;
}

export function sectionContext(node, context) {
  return inherit(context, node.attrs.kind, node.attrs.model);
}
export function fenceFor(node) {
  const { kind, model, fence } = node.attrs;
  const match = fence?.match(containerFence);
  if (match && match[2] === kind && (match[3] || '') === model) return fence;
  return `::: ${kind}${model ? ` ${model}` : ''}`;
}

// Nested markdown-it containers must use a longer outer fence. Preserve the
// original spelling and whitespace unless newly inserted children require it.
function sectionFences(fence, content, closing = null) {
  const old = fence.match(/^:+/)[0];
  const inner = [...content.matchAll(/^ *(:{3,})(?=[ \t\r\n]|$)/gm)].map((match) => match[1].length);
  const length = Math.max(old.length, ...inner.map((size) => size + 1));
  const marker = ':'.repeat(length);
  return { open: fence.replace(/^:+/, marker), close: closing ? closing.replace(/^:+/, marker) : marker };
}

export function serializeBlock(node, context, { escape = null, indent = '', rich = null } = {}) {
  const children = (parent, ctx) => {
    const parts = [];
    parent.forEach((child) => parts.push(serializeBlock(child, ctx, { escape, rich })));
    return parts.filter(Boolean).join('\n\n');
  };
  switch (node.type.name) {
    case 'paragraph':
      return serializeInline(node.content, context, { escape, indent });
    case 'heading': {
      const text = serializeInline(node.content, context, { escape, indent });
      if (text.includes('\n')) throw new SourceError('Headings must be a single line');
      return `${'#'.repeat(node.attrs.level)}${text ? ` ${text}` : ''}`;
    }
    case 'bulletList':
    case 'orderedList': {
      const items = [];
      node.forEach((item, _, index) => {
        const marker =
          node.type.name === 'bulletList'
            ? `${node.attrs.bullet || '-'} `
            : `${(node.attrs.start ?? 1) + index}${node.attrs.bullet || '.'} `;
        const inner = indent + ' '.repeat(marker.length);
        const blocks = [];
        item.forEach((child) => blocks.push(serializeBlock(child, context, { escape, indent: inner, rich })));
        items.push(`${marker}${blocks.join(`\n\n${inner}`)}`);
      });
      return items.join(node.attrs.tight ? `\n${indent}` : `\n\n${indent}`);
    }
    case 'blockquote': {
      const inner = children(node, context);
      return inner
        .split('\n')
        .map((line) => (line ? `> ${line}` : '>'))
        .join(`\n${indent}`);
    }
    case 'authorshipSection': {
      const ctx = sectionContext(node, context);
      const content = children(node, ctx);
      const fence = sectionFences(fenceFor(node), content);
      return `${fence.open}\n\n${content}\n\n${fence.close}`;
    }
    case 'richBlock': {
      const entry = rich?.get(node.attrs.srcId);
      if (!entry) throw new SourceError('Unknown rich block; reload the editor', { srcId: node.attrs.srcId });
      return entry.raw;
    }
    default:
      throw new SourceError(`Unsupported block ${node.type.name}`);
  }
}

// Normalized form for checking that serialized Markdown means what the editor
// shows: whitespace collapses as it does in the rendered page.
function semantic(json) {
  return JSON.stringify(json, (key, value) => {
    if (key === 'id') return undefined;
    if (key === 'text' && typeof value === 'string') return value.replace(/\s+/g, ' ');
    if (key === 'type' && value === 'softBreak') return 'text';
    return value;
  });
}
function collapse(json) {
  // Adjacent text and soft breaks compare as one run of text.
  if (!json.content) return comparableBreak(json);
  const content = [];
  for (const child of json.content.map(collapse)) {
    const prev = content.at(-1);
    const asText = child.type === 'softBreak' ? { ...child, type: 'text', text: ' ' } : child;
    if (prev && prev.type === 'text' && asText.type === 'text' && JSON.stringify(prev.marks) === JSON.stringify(asText.marks))
      content[content.length - 1] = { ...prev, text: (prev.text + asText.text).replace(/\s+/g, ' ') };
    else content.push(asText);
  }
  if (content[0]?.type === 'text') content[0] = { ...content[0], text: content[0].text.replace(/^\s+/, '') };
  const lastText = content.at(-1);
  if (lastText?.type === 'text') content[content.length - 1] = { ...lastText, text: lastText.text.replace(/\s+$/, '') };
  return { ...json, content: content.filter((c) => c.type !== 'text' || c.text) };
}
const meaning = (json) => semantic(collapse(json));

// Smallest set of text nodes to escape so that `serialize(escape)` means what
// the editor shows (checked by parsing it again).
export function minimalEscapes(node, serialize, means) {
  if (means(serialize(null))) return serialize(null);
  const candidates = [];
  node.descendants((child) => {
    if (child.isText && !child.marks.some((m) => m.type.name === 'code') && /[\\`*_[\]<>~|&#+=-]|\d[.)]/.test(child.text)) candidates.push(child);
  });
  const escape = new Set();
  let found = false;
  for (const candidate of candidates) {
    escape.add(candidate);
    if (means(serialize(escape))) {
      found = true;
      break;
    }
  }
  if (!found) return null;
  for (const candidate of [...escape]) {
    escape.delete(candidate);
    if (!means(serialize(escape))) escape.add(candidate);
  }
  return serialize(escape);
}

// Serializes an edited block, escaping only where plain text would change
// what the Markdown means. Fails rather than writing a lossy block.
export function minimalMarkdown(node, context, rich = null) {
  if (node.type.name === 'richBlock') return serializeBlock(node, context, { rich });
  const expected = meaning(node.toJSON());
  const text = minimalEscapes(
    node,
    (escape) => serializeBlock(node, context, { escape, rich }),
    (candidate) => {
      const nodes = parseBody(candidate, context, { check: false }).doc.content;
      return nodes.length === 1 && meaning(bodySchema.nodeFromJSON(nodes[0]).toJSON()) === expected;
    }
  );
  if (text === null)
    throw new SourceError(`This ${node.type.name} cannot be saved as Markdown without changing it`, {
      text: node.textContent.slice(0, 120),
    });
  return text;
}
export const serializeEdited = minimalMarkdown;

const isEmpty = (node) => node.type.name === 'paragraph' && node.content.size === 0;

// LCS alignment of editor nodes to base segments by exact meaning.
function align(nodes, segments) {
  const a = nodes.map((node) => strip(node.toJSON()));
  const b = segments.map((segment) => strip(bodySchema.nodeFromJSON(segment.json).toJSON()));
  const table = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
  const match = new Array(a.length).fill(-1);
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (a[i] === b[j]) {
      match[i++] = j++;
    } else if (table[i + 1][j] >= table[i][j + 1]) i++;
    else j++;
  }
  // Pair edited containers with the base container they replaced, so their
  // fence and inner gaps survive.
  let lastBase = -1;
  for (let i = 0; i < a.length; i++) {
    if (match[i] >= 0) {
      lastBase = match[i];
      continue;
    }
    if (nodes[i].type.name !== 'authorshipSection') continue;
    const nextBase = match.slice(i + 1).find((m) => m >= 0) ?? segments.length;
    for (let j = lastBase + 1; j < nextBase; j++) {
      if (segments[j].container && !match.includes(j) && !match.includes(-2 - j)) {
        match[i] = -2 - j;
        lastBase = j;
        break;
      }
    }
  }
  return match;
}

function emitChildren(parent, segments, base, context, rich, range) {
  const nodes = [];
  parent.forEach((node) => {
    if (!isEmpty(node)) nodes.push(node);
  });
  const match = align(nodes, segments);
  const parts = [];
  let previousEmitted = null;
  nodes.forEach((node, i) => {
    let text;
    const exact = match[i] >= 0 ? segments[match[i]] : null;
    const paired = match[i] <= -2 ? segments[-2 - match[i]] : null;
    if (exact) text = exact.raw;
    else if (paired) text = emitSection(node, paired, base, context, rich);
    else if (node.type.name === 'authorshipSection') text = emitSection(node, null, base, context, rich);
    else text = serializeEdited(node, context, rich);
    if (!text) return;
    let separator = '\n\n';
    const currentIndex = Math.max(match[i], -2 - match[i]);
    const previous = previousEmitted;
    if (previous !== null && previous >= 0 && match[i] !== -1 && currentIndex === previous + 1)
      separator = base.body.slice(endOffset(base.offsets, base.body, segments[previous].lines[1]), base.offsets[segments[currentIndex].lines[0]]);
    parts.push(parts.length === 0 ? text : separator + text);
    previousEmitted = match[i] === -1 ? -1 : currentIndex;
  });
  // Preserve the original space around the children when the first/last
  // child is still the original first/last segment.
  const firstKept = nodes.length && segments.length && Math.max(match[0], -2 - match[0]) === 0;
  const lastKept =
    nodes.length && segments.length && Math.max(match.at(-1), -2 - match.at(-1)) === segments.length - 1;
  const lead = firstKept ? base.body.slice(range.start, base.offsets[segments[0].lines[0]]) : range.lead;
  const tail = lastKept ? base.body.slice(endOffset(base.offsets, base.body, segments.at(-1).lines[1]), range.end) : range.tail;
  return { lead, content: parts.join(''), tail, empty: !parts.length };
}

function emitSection(node, segment, base, context, rich) {
  const ctx = sectionContext(node, context);
  const fence = segment && fenceFor(node) === fenceFor({ attrs: { ...node.attrs, fence: segment.container.fence } }) ? segment.container.fence : fenceFor(node);
  const inner = emitChildren(
    node,
    segment?.children || [],
    base,
    ctx,
    rich,
    segment
      ? { start: segment.container.contentStart, end: segment.container.contentEnd, lead: '\n', tail: '\n\n' }
      : { lead: '\n', tail: '\n\n' }
  );
  if (inner.empty) return '';
  const safe = sectionFences(fence, inner.content, segment?.container.closing);
  return `${safe.open}\n${inner.lead}${inner.content}${inner.tail}${safe.close}`;
}

// Writes an edited editor document back into the body at `base`, keeping the
// bytes of everything the editor did not change.
export function serializeBody(docJSON, base, context) {
  const doc = bodySchema.nodeFromJSON(docJSON);
  doc.check();
  const rich = base.rich;
  const out = emitChildren(doc, base.segments, base, context, rich, {
    start: 0,
    end: base.body.length,
    lead: base.lead,
    tail: base.tail || '\n',
  });
  if (out.empty) return base.lead + (base.tail || '\n');
  return out.lead + out.content + out.tail;
}

// ---------------------------------------------------------------------------
// Whole posts

export const postContext = (data) => ({ kind: data.authorship, model: data.model || '' });

// Editable frontmatter fields. A field `x` takes its authorship from
// `xAuthorship` / `xModel`, falling back to the post's `authorship` / `model`.
// `plain` fields hold one authorship; `inline` fields are inline Markdown.
export const defaultFields = [
  { name: 'title', format: 'plain' },
  { name: 'description', format: 'inline' },
];
export const fieldContexts = (data, fields = defaultFields) =>
  Object.fromEntries(
    fields.map(({ name }) => [
      name,
      inherit({ kind: '', model: '' }, data[`${name}Authorship`] || data.authorship, data[`${name}Model`] || data.model || ''),
    ])
  );

export function splitSource(source) {
  const parsed = matter(source);
  const bodyStart = source.length - parsed.content.length;
  if (source.slice(bodyStart) !== parsed.content) throw new SourceError('Could not locate the post body');
  return { data: parsed.data, frontmatter: source.slice(0, bodyStart), body: parsed.content };
}

function plainField(text, ctx) {
  return { type: 'doc', content: text ? [{ type: 'text', text, marks: [{ type: 'authorship', attrs: ctx }] }] : [] };
}

function inlineField(text, ctx) {
  try {
    const tokens = md.parseInline(text, {})[0]?.children || [];
    const doc = { type: 'doc', content: inlineJSON(tokens, ctx) };
    richFieldSchema.nodeFromJSON(doc).check();
    if (serializeInline(richFieldSchema.nodeFromJSON(doc).content, ctx) !== text) throw new SourceError('field would change');
    return doc;
  } catch (error) {
    if (!(error instanceof SourceError)) throw error;
    return null;
  }
}

export function parsePost(source, { fields = defaultFields } = {}) {
  const { data, frontmatter, body } = splitSource(source);
  const context = postContext(data);
  const parsedBody = parseBody(body, context);
  const contexts = fieldContexts(data, fields);
  const docs = {};
  for (const { name, format } of fields) {
    const value = data[name];
    if (value === undefined || value === null || value === '') docs[name] = null;
    else docs[name] = format === 'inline' ? inlineField(String(value), contexts[name]) : plainField(String(value), contexts[name]);
  }
  return {
    source,
    revision: revisionOf(source),
    data,
    frontmatter,
    context,
    contexts,
    body: parsedBody,
    fields: docs,
  };
}

// The model sent to the browser: no raw source of artifacts, only their
// rendered HTML (from the site's `render`) and identity.
export function editorModel(post, { slug, path, render }) {
  return {
    slug,
    path,
    revision: post.revision,
    context: post.context,
    contexts: post.contexts,
    doc: post.body.doc,
    fields: post.fields,
    rich: Object.fromEntries(
      [...post.body.rich.values()].map((entry) => [
        entry.srcId,
        {
          kind: entry.kind,
          label: entry.label,
          line: entry.lines[0] + 1,
          html: render(entry.raw, { authorship: entry.context.kind, model: entry.context.model }),
        },
      ])
    ),
    unsupported: post.body.unsupported,
  };
}

// --- Frontmatter fields ----------------------------------------------------

const yamlString = (value) => JSON.stringify(value);

// Replaces (or inserts after `after`) top-level keys, leaving every other byte.
export function updateFrontmatter(frontmatter, updates, after = {}) {
  const lines = frontmatter.split('\n');
  const end = lines.findIndex((line, i) => i > 0 && /^---\s*$/.test(line));
  if (lines[0].trim() !== '---' || end < 0) throw new SourceError('Missing frontmatter');
  for (const [key, value] of Object.entries(updates)) {
    const at = lines.findIndex((line, i) => i > 0 && i < end && line.startsWith(`${key}:`));
    let span = 1;
    if (at >= 0) while (at + span < end && /^[ \t]+\S|^[ \t]*$/.test(lines[at + span]) && !/^\S/.test(lines[at + span])) span++;
    const next = value === undefined || value === null || value === '' ? [] : [`${key}: ${yamlString(value)}`];
    if (at >= 0) lines.splice(at, span, ...next);
    else if (next.length) {
      const anchor = after[key] ? lines.findIndex((line, i) => i > 0 && line.startsWith(`${after[key]}:`)) : -1;
      lines.splice(anchor >= 0 ? anchor + 1 : lines.findIndex((line, i) => i > 0 && /^---\s*$/.test(line)), 0, ...next);
    }
  }
  return lines.join('\n');
}

function singleAuthorship(doc, field) {
  const marks = new Map();
  doc.descendants((node) => {
    const mark = node.marks.find((m) => m.type.name === 'authorship');
    if (node.isText && mark) marks.set(`${mark.attrs.kind}\u0000${mark.attrs.kind === 'human' ? '' : mark.attrs.model}`, mark.attrs);
  });
  if (marks.size > 1)
    throw new SourceError(`The ${field} has one authorship value; choose an authorship for the whole ${field}`, { field });
  return [...marks.values()][0];
}

// Applies edited fields; returns the new frontmatter.
export function applyFields(post, edited, fields = defaultFields) {
  const updates = {};
  const after = {};
  const { data, contexts } = post;
  for (const { name, format, label = name } of fields) {
    if (!edited[name] || data[name] === undefined) continue;
    const ctx = contexts[name];
    if (format === 'plain') {
      const doc = titleSchema.nodeFromJSON(edited[name]);
      doc.check();
      const text = doc.textContent;
      if (!text.trim()) throw new SourceError(`The ${label} cannot be empty`, { field: name });
      const authorship = singleAuthorship(doc, label) || ctx;
      if (text !== data[name]) updates[name] = text;
      if (!sameAuthorship(authorship, ctx)) {
        updates[`${name}Authorship`] = authorship.kind;
        updates[`${name}Model`] = authorship.kind === 'human' ? null : authorship.model || null;
        after[`${name}Authorship`] = name;
        after[`${name}Model`] = `${name}Authorship`;
      }
      continue;
    }
    const doc = richFieldSchema.nodeFromJSON(edited[name]);
    doc.check();
    const expected = meaning(doc.toJSON());
    let text = minimalEscapes(
      doc,
      (escape) => serializeInline(doc.content, ctx, { escape }),
      (candidate) => {
        try {
          const parsed = { type: 'doc', content: inlineJSON(md.parseInline(candidate, {})[0]?.children || [], ctx) };
          return meaning(richFieldSchema.nodeFromJSON(parsed).toJSON()) === expected;
        } catch (error) {
          if (error instanceof SourceError) return false;
          throw error;
        }
      }
    );
    if (text === null) throw new SourceError(`The ${label} cannot be saved as Markdown without changing it`, { field: name });
    if (text.includes('\n')) text = text.replace(/\n/g, ' ');
    if (text !== String(data[name])) updates[name] = text;
  }
  return Object.keys(updates).length ? updateFrontmatter(post.frontmatter, updates, after) : post.frontmatter;
}

// Applies an editor save to a post parsed at the same revision.
export function applyEdit(post, { doc, fields = {} }, fieldConfig = defaultFields) {
  const frontmatter = applyFields(post, fields, fieldConfig);
  const body = doc ? serializeBody(doc, post.body, post.context) : post.body.body;
  return frontmatter + body;
}
