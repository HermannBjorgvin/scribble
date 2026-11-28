# Integration guide

An Astro integration that turns a site's own post pages into an in-place
Markdown editor during `astro dev`, records who wrote every passage, and lets
the author ask an already running Claude Code or Codex session for help.

The editor runs only on the local dev server. `astro build` (any mode) never
injects its client, registers its API, loads the agent bridge, or emits source
markers.

Examples use the intended public package name. The package is currently developed locally and is not published to npm.

## What it does

- **Edits the real page.** Tiptap/ProseMirror mounts on the rendered post body
  and on configured frontmatter fields (title, deck, caption…). Typography and
  layout stay the site's.
- **Markdown stays the source of truth.** Posts are split into source blocks.
  Untouched blocks keep their exact bytes; edited blocks are re-serialized
  with the fewest escapes that keep their meaning, and verified by parsing
  them again. Raw HTML, diagrams, iframes and other artifacts are rendered
  intact as selectable rich blocks. Saves reference server-owned source by ID.
- **Authorship.** Every text run carries a `human | reworded | mixed | agent`
  mark with an optional model. Typed text is human; existing labels survive
  edits, moves and formatting; accepted agent proposals keep the agent's
  label; external pastes ask for their origin; undo includes provenance.
- **Local drafts and explicit saves.** Typing checkpoints a draft in the
  browser tab. Save or Ctrl/⌘ S writes the Markdown file. Changes on disk merge
  line-wise or produce a conflict. Writes are atomic and use the site's validator.
- **Astro content collections.** Use normal collection loaders. Scribble lets
  Astro reload after a source change and restores the local draft, cursor and
  scroll position. It also supports sites that render Markdown directly.
- **Sends instructions to an existing agent session.** The quill app in Astro’s dev toolbar picks a
  Claude Code session (inbox socket) or Codex thread (`codex queue`). It never
  starts a new conversation and never guesses the destination from recent
  chats. Requests carry the verbatim instruction, clearly delimited, plus
  generated context: file, revision, exact source block, section and
  neighbours. Agents answer through `respond.mjs`, as described in
  [AGENT_CONTRACT.md](../AGENT_CONTRACT.md).

## Usage

For a local checkout, run `npm install` in Scribble first. Then, from your
Astro project, run `npm install --save-dev /absolute/path/to/scribble`.


```js
// astro.config.mjs
import { defineConfig } from 'astro/config';
import scribble from '@hermannbjorgvin/scribble';

export default defineConfig({
  integrations: [
    scribble({
      posts: 'content/posts', // <slug>.md files, relative to the project root
      route: '/blog/[slug]/', // where those posts are rendered
      body: 'article.prose', // element holding the rendered body
      fields: [
        { name: 'title', format: 'plain', selector: 'h1' },
        { name: 'description', format: 'inline', selector: '.deck' },
      ],
      render: (markdown, { authorship, model }) => myRenderer(markdown, { authorship, model }),
      validate: (file, source) => myValidator(file, source), // throw to refuse a save
      labels: { human: 'Written by me · verbatim', reworded: 'Reworded by agent', mixed: 'Agent-written with my input', agent: 'Written by an agent' },
      toolbar: true, // default; false keeps the floating connection panel
      client: 'src/editor-hooks.js', // optional browser rendering hooks
      reloadAfterSave: true, // default; false for direct-file rendering without collection reloads
      site: 'example.com', // name used in agent messages
      stateDir: '.editor-local', // agent destination, requests, responses (gitignore it)
      reloadOn: ['content/assets'], // other inputs whose changes reload clean editor tabs
      enabled: process.env.SCRIBBLE !== '0',
    }),
  ],
});
```

## The interface with the site

Everything specific to a site goes through the options above. Scribble itself
knows nothing about the site's paths, styling or frontmatter beyond the
conventions below.

1. **Authorship Markdown.** CommonMark with raw HTML and linkify,
   `::: human|reworded|mixed|agent [MODEL]` containers (markdown-it-container
   named `authorship`), and `<span data-author="…" data-model="…">` inline
   spans. Frontmatter `authorship` / `model` set the post default; a field
   `x` may override it with `xAuthorship` / `xModel`. `@hermannbjorgvin/scribble/markdown`
   exports the parser Scribble uses; the site's renderer must tokenize the
   same way. A test against your real posts is cheap; see
   the basic example in `examples/basic`.
2. **Rendering and source markers.** Your page may read from an Astro content
   collection (for example, `glob()` over the post directory). Render its `body`
   with the same Markdown dialect as Scribble. In dev, pass `insertSourceMarkers`
   from `@hermannbjorgvin/scribble/markers` to your markdown-it token stream. It
   wraps blocks in comments so Scribble can adopt diagrams and iframes without
   recreating them. Keep the marker transform out of production builds.
3. **`render(markdown, context)`** returns the HTML the site would show for
   one block, for previews. **`validate(file, source)`** throws if a source
   is not a valid post.
4. **Disclosure styling** can use the optional [authorship module](./authorship.md)
   or the site's own CSS and controls. Scribble's marks render
   `span.authored.authored-<kind>[data-provenance][data-provenance-kind]`.
5. **Browser rendering hooks.** `client` names a module relative to the Astro
   project root. It is loaded only on editable pages in dev. Both exports are
   optional:

   ```js
   export function prepare({ article, fields }) {
     // Remove reading-only decorations before the editor adopts the page.
     article.querySelectorAll('.my-authorship-label').forEach((node) => node.remove());
   }

   export function mountRichBlock({ element, kind, adopted }) {
     // Initialize your diagram/component renderer when needed.
     // adopted means the existing page element was reused.
     // Return a synchronous cleanup function for listeners or observers.
   }
   ```

   The package does not require Mermaid or a particular disclosure-label class.
   The site owns diagram rendering, theme changes and any custom artifact scripts.

## Editor UI

Scribble's quill opens an Astro toolbar window with the agent connection and this
post's request history. Older requests load as you scroll; the list also has a
keyboard-accessible Older requests button. The gear button opens connection settings in a separate view. Save and Preview stay on
the page, alongside the contextual prompt for selections and rich blocks.

The window and badges use Astro's public toolbar components. The other editor
controls use standard HTML with scoped styles matching the toolbar palette;
buttons retain native disabled and form-submission behaviour. These styles affect
only the local editor. The site owns the article and reader-facing attribution.

## Page lifecycle

Scribble initializes on `astro:page-load` and cleans up on `astro:before-swap`,
including on sites using `ClientRouter`. Non-post pages do not load the editor or
request an API token.

Drafts use `sessionStorage`: they survive reloads and navigation in the same tab,
not closing that tab. A draft includes text, attribution, fields, cursor, scroll
position and any unfinished prompt. Save before closing the tab. Undo history
lasts until a page reload. If browser storage fails, Scribble shows an error and
warns before leaving rather than treating the draft as saved.

**Send** saves the current text and queues its agent instruction in one
server request. A receipt in the local state directory lets a reloaded tab recover
the outcome without sending the instruction again. Check the
Scribble panel for delivery status. Changes merged from disk require reviewing
and selecting the request target again before sending.

External changes never silently replace a dirty draft. The next explicit save
merges against its original revision or asks you to resolve a conflict. The dev
server retains source revisions in `stateDir/revisions` so this also works across
a server restart and long-lived tabs. These files remain until you clear the local
state directory; save or discard all tab drafts before clearing it. Keep the whole
state directory out of Git.

## Rich-block proposals

A selection or cursor request can return HTML, Mermaid, fenced code or a mix of
prose and rich blocks. Pending proposals appear beside the target passage with
Accept and Reject controls, and return automatically after a reload. These
preview cards are editor decorations and are never saved as article content.
Scribble previews rich HTML in a sandbox with scripts disabled. Accept inserts
it at the selected range with the proposal's authorship;
Undo removes the insertion. Reject leaves the document unchanged. Save writes
its exact source to Markdown. Accepted sources remain in the local state directory
so drafts can still be saved after restarting the server.

The preview iframe is only for reviewing the proposal. Accepted HTML renders
inline in the article. Use **Preview** to run interactive content without the
editor. Sites can use `mountRichBlock` for initialization inside the editor.
Supporting JS, CSS and images are regular files in the site's asset directories;
rejecting a proposal does not delete those files.

## Preview mode

**Preview** saves the current draft and opens the same page without the editor.
The page loads normally, including scripts in accepted rich blocks. Unchecking **Preview**
returns to in-place editing. Conflicts or unsaved fields keep the editor open.
The preview URL uses `?scribble-preview=1`; this mode and its Preview control exist
only on the local dev server.

After a collection save, Scribble waits for Astro's native reload, then resumes
Preview on the refreshed page. If a loader fails, the editor stays open; fix the
loader error and reload. Set `reloadAfterSave: false` for sites that read Markdown
directly and do not reload after saving.

For a clean preview, Scribble also calls Astro's public
[`refreshContent()` API](https://docs.astro.build/en/reference/integrations-reference/#refreshcontent-option).
This refreshes all collection loaders, including remote loaders. The call alone
does not guarantee freshness immediately after a write: Astro can skip it while
reloading the content configuration.

## Security

The API lives under `/__editor/api` on the dev server only. Every request
must:

- come from loopback;
- carry a Host of `localhost`, `127.0.0.1` or `[::1]` on the server's own port;
- pass the browser's same-origin checks (`Origin`, `Sec-Fetch-Site`);
- send the per-process token from `/__editor/api/session`, which answers only
  same-origin page requests.

Request bodies are JSON, capped at 2 MB. Only existing `<slug>.md` files
inside `posts` are readable or writable; symlinks out are refused. There is
no endpoint for arbitrary file writes or commands. Agent delivery uses
`execFile` argv for Codex and the documented inbox socket for Claude Code. It
honours `CODEX_HOME` and `CLAUDE_CONFIG_DIR`, and validates a Claude
session's live pid, start time, pid namespace and socket before trusting its
registry entry.

## Tests

`npm test` from the package directory runs the package's own tests on
fixtures: the Markdown mapping, store, API guards, agent adapters and request
states. The example uses only fictional content. Consumer sites should also test their own posts and bespoke artifacts.

## Reader-facing attribution

See [authorship setup](./authorship.md) for the optional renderer, CSS and Astro control. They are independent of the dev-only editor and can be used in production.
