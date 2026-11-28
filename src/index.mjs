// Scribble: Astro integration for a local in-place editor. It does nothing outside
// `astro dev`: builds (including draft previews) never inject the client,
// register the API, or load the agent bridge.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tiptapDeps = [
  '@tiptap/core',
  '@tiptap/pm/state',
  '@tiptap/pm/view',
  '@tiptap/pm/model',
  '@tiptap/pm/history',
  '@tiptap/pm/transform',
  '@tiptap/extension-document',
  '@tiptap/extension-paragraph',
  '@tiptap/extension-text',
  '@tiptap/extension-heading',
  '@tiptap/extension-bold',
  '@tiptap/extension-italic',
  '@tiptap/extension-code',
  '@tiptap/extension-strike',
  '@tiptap/extension-link',
  '@tiptap/extension-hard-break',
  '@tiptap/extension-blockquote',
  '@tiptap/extension-list',
  '@tiptap/extensions',
];

function findRepoRoot(start) {
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    if (path.dirname(dir) === dir) return start;
  }
}

/**
 * @typedef {object} EditorField
 * @property {string} name      Frontmatter key; authorship lives in `${name}Authorship` / `${name}Model`.
 * @property {'plain'|'inline'} format  `plain`: text with one authorship; `inline`: inline Markdown.
 * @property {string} selector  Element on the post page that renders the field.
 * @property {string} [label]   Name used in messages ("cover caption").
 *
 * @typedef {object} EditorOptions
 * @property {string} posts     Directory of `<slug>.md` posts, relative to the project root.
 * @property {string} route     Post URL pattern, e.g. '/blog/[slug]/'.
 * @property {string} body      Selector of the element that holds the rendered post body.
 * @property {(markdown: string, context: { authorship: string, model: string }) => string} render
 *           Renders one source block to the HTML the site would show (rich-block previews).
 * @property {(file: string, source: string) => void} [validate]  Throws if a post source is invalid.
 * @property {EditorField[]} [fields]
 * @property {Record<'human'|'reworded'|'mixed'|'agent', string>} [labels]  Disclosure wording.
 * @property {string} [site]    Name used in agent messages.
 * @property {string} [stateDir] Local editor/agent state, relative to the project root.
 * @property {string[]} [reloadOn] Other files/directories whose changes reload clean editor tabs.
 * @property {string} [client] Browser module exporting prepare() and mountRichBlock() hooks.
 * @property {boolean} [reloadAfterSave=true] Posts use a collection whose changes reload the page.
 * @property {boolean} [toolbar=true] Use Astro’s dev toolbar; falls back to a floating panel when disabled.
 * @property {boolean} [enabled]
 */

/** @param {EditorOptions} options */
export default function scribble(options) {
  let resolved = null;
  return {
    name: '@hermannbjorgvin/scribble',
    hooks: {
      'astro:config:setup': ({ command, config, injectScript, updateConfig, addDevToolbarApp }) => {
        if (command !== 'dev' || options.enabled === false) return;
        for (const key of ['posts', 'route', 'body', 'render'])
          if (!options[key]) throw new Error(`@hermannbjorgvin/scribble: the "${key}" option is required`);
        if (!options.route.includes('[slug]')) throw new Error('@hermannbjorgvin/scribble: "route" must contain [slug]');
        const toolbar = options.toolbar !== false && config.devToolbar?.enabled !== false;
        if (toolbar) addDevToolbarApp({ id: 'scribble', name: 'Scribble', icon: fs.readFileSync(new URL('./icons/feather.svg', import.meta.url), 'utf8'), entrypoint: new URL('./client/toolbar.js', import.meta.url) });
        const root = fileURLToPath(config.root);
        const at = (file) => path.resolve(root, file);
        const fields = (options.fields || []).map(({ name, format = 'plain', selector, label = name }) => {
          if (!/^[A-Za-z][A-Za-z0-9]*$/.test(name) || !['plain', 'inline'].includes(format) || !selector)
            throw new Error(`@hermannbjorgvin/scribble: invalid field ${JSON.stringify(name)}`);
          return { name, format, selector, label };
        });
        resolved = {
          root,
          repoRoot: findRepoRoot(root),
          postsDir: at(options.posts),
          stateDir: at(options.stateDir || '.editor-local'),
          reloadOn: (options.reloadOn || []).map(at),
          fields,
          render: options.render,
          validate: options.validate,
          site: options.site || 'Local site',
          client: { toolbar, route: options.route, body: options.body, fields, labels: options.labels, reloadAfterSave: options.reloadAfterSave !== false },
        };
        // Only non-secret settings go into the page; the API token is fetched
        // from /session, and only on matching post pages.
        const hooks = options.client ? `() => import(${JSON.stringify(at(options.client))})` : 'undefined';
        injectScript('page', `import { start } from '@hermannbjorgvin/scribble/client'; start(${JSON.stringify(resolved.client)}, { loadHooks: ${hooks} });`);
        updateConfig({ vite: { optimizeDeps: { include: tiptapDeps.map((dep) => `@hermannbjorgvin/scribble > ${dep}`) } } });
      },
      'astro:server:setup': async ({ server, logger, refreshContent }) => {
        if (!resolved) return;
        const { attachEditor } = await import('./server.mjs');
        attachEditor(server, resolved, { logger, refreshContent });
      },
    },
  };
}
