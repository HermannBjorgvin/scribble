// Optional server-side Markdown renderer. It shares Scribble's authorship syntax;
// it does not import the editor or the agent bridge. HTML is trusted author input.
import MarkdownIt from 'markdown-it';
import container from 'markdown-it-container';
import { JSDOM } from 'jsdom';

export const defaultLabels = {
  human: 'Written by a human · verbatim',
  reworded: 'Reworded by agent',
  mixed: 'Agent-written with human input',
  agent: 'Written by an agent',
};

export function createAuthorshipRenderer({ labels = {}, configure } = {}) {
  const authors = { ...defaultLabels, ...labels };
  const escape = (value) =>
    String(value).replace(
      /[&<>"']/g,
      (c) =>
        ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[
          c
        ])
    );

  function provenance(kind, model) {
    if (!Object.hasOwn(authors, kind))
      throw new Error(`Unknown authorship: ${kind}`);
    return `${authors[kind]}${
      kind !== 'human' && model ? ` · Model: ${model}` : ''
    }`;
  }
  function attributed(text, kind = 'mixed', model) {
    const info = escape(provenance(kind, model));
    return `<span class="authored authored-${kind}" data-provenance="${info}" data-provenance-kind="${kind}"${kind === 'human' ? '' : ` title="${info}"`}>${escape(
      text
    )}</span>`;
  }

  const md = new MarkdownIt({ html: true, linkify: true });
  md.use(container, 'authorship', {
    validate: (info) => /^(human|reworded|mixed|agent)(?:\s+.*)?$/.test(info.trim()),
    render(tokens, index) {
      if (tokens[index].nesting === -1) return '</div>\n';
      const [, kind, model = ''] = tokens[index].info
        .trim()
        .match(/^(human|reworded|mixed|agent)(?:\s+(.*))?$/);
      return `<div data-author="${kind}" data-model="${escape(model)}">\n`;
    },
  });
  configure?.(md);

  // `transformTokens(tokens, source)` lets the local editor wrap source blocks
  // in markers during development; published pages never pass it.
  function renderBlocks(source, transformTokens) {
    const env = {};
    const tokens = md.parse(source, env);
    return md.renderer.render(transformTokens ? transformTokens(tokens, source) : tokens, md.options, env);
  }

  function renderContent(
    source,
    { authorship = 'human', model, inline = false, transformTokens } = {}
  ) {
    provenance(authorship, model);
    const dom = new JSDOM(
      `<body><article>${
        inline ? md.renderInline(source) : renderBlocks(source, transformTokens)
      }</article></body>`
    );
    const document = dom.window.document;
    const article = document.querySelector('article');
    for (const el of article.querySelectorAll('[data-author]'))
      provenance(el.dataset.author);
    const headings = [];
    const ids = new Map();
    for (const el of article.querySelectorAll('h2,h3')) {
      const base =
        el.textContent
          .toLowerCase()
          .normalize('NFKD')
          .replace(/[^a-z0-9\s-]/g, '')
          .trim()
          .replace(/\s+/g, '-') || 'section';
      const count = (ids.get(base) || 0) + 1;
      ids.set(base, count);
      el.id ||= count === 1 ? base : `${base}-${count}`;
      if (el.tagName === 'H2') headings.push({ id: el.id, text: el.textContent });
    }
    function walk(node, inherited) {
      if (node.nodeType === 3) {
        if (!node.textContent.trim()) return;
        const span = document.createElement('span');
        const info = provenance(inherited.kind, inherited.model);
        span.className = `authored authored-${inherited.kind}`;
        span.dataset.provenance = info;
        span.dataset.provenanceKind = inherited.kind;
        if (inherited.kind !== 'human') span.title = info;
        node.replaceWith(span);
        span.append(node);
        return;
      }
      if (node.nodeType !== 1) return;
      const context = node.hasAttribute('data-author')
        ? {
            kind: node.dataset.author,
            model:
              node.dataset.model ||
              (node.dataset.author === inherited.kind ? inherited.model : ''),
          }
        : inherited;
      if (node.matches('script,style,svg,pre,.mermaid')) {
        // Keep code and diagrams intact; disclose their provenance on the whole artifact.
        if (!node.matches('script,style')) {
          node.dataset.provenance = provenance(context.kind, context.model);
          node.dataset.provenanceKind = context.kind;
          if (context.kind !== 'human') node.title = node.dataset.provenance;
          node.classList.add('authored-artifact', `artifact-${context.kind}`);
          node.tabIndex = 0;
        }
        return;
      }
      [...node.childNodes].forEach((child) => walk(child, context));
      if (node.matches('a')) {
        const infos = new Set(
          [...node.querySelectorAll('[data-provenance]')].map(
            (el) => el.dataset.provenance
          )
        );
        if (infos.size === 1) {
          node.dataset.provenance = [...infos][0];
          node.dataset.provenanceKind = node.querySelector('[data-provenance]').dataset.provenanceKind;
          if (node.dataset.provenanceKind !== 'human') node.title = node.dataset.provenance;
        }
      }
    }
    walk(article, { kind: authorship, model });
    const reading = article.cloneNode(true);
    reading
      .querySelectorAll('pre,.mermaid,script,style')
      .forEach((el) => el.remove());
    const result = {
      html: article.innerHTML,
      headings,
      text: reading.textContent,
    };
    dom.window.close();
    return result;
  }
  return { md, renderContent, attributed, provenance, escape };
}
