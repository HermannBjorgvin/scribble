<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/scribble-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./docs/assets/scribble-light.svg" />
  <img src="./docs/assets/scribble-light.svg" width="768" alt="Scribble — a hand holding a quill, revealing a mechanical arm beneath. In-place editing, Agent agnostic, AI Disclosure." />
</picture>

# Scribble

Scribble is an AI agent connected in-place editor for Astro. Designed with Markdown and Git in mind. You edit the rendered page, and Scribble saves the changes to the `.md` file.

It also allows you to select text or elements and send requests to the Claude Code or Codex session that started the astro dev server.

Scribble also adds agent attribution, classifying the text you write as being either your writing, or the agent's or a mix of the two. This is my idea to allow me to be transparent in my writings if I want to include a snippet from an agent or have an agent generate a short piece of text or a diagram the reader can know what they are reading and how it was made.

In my mind this builds trust and if you don't include any AI disclosure on your blog posts then people might still assume what you wrote was written by an agent.

## Editing

Click into a paragraph to write, or select text and tell your agent what to change. Place the cursor where you want it to add text, a chart or another element. Proposed additions and replacements appear on the page for you to accept or reject.

Instructions go to your existing Claude Code or Codex session, where the conversation continues. The main panel sends instructions for the whole post and shows request progress.

Drafts are saved in the browser tab. **Save** or **Ctrl/⌘ S** writes the Markdown file.
**Preview** saves and opens the page without editing controls, so you can try interactive content. Uncheck **Preview** to return to editing.

<img src="./docs/assets/editing.png" width="760" alt="Close-up of the formatting tools and agent prompt: Add a diagram comparing routes by distance, hills and places to stop." />

An agent can propose diagrams, HTML or interactive elements at your cursor, too.
You review them in the article before accepting. Proposal previews don't run scripts;
use **Preview** to try the accepted result. Hover an existing diagram or embed and click the quill to ask the agent for changes.
You can also Tab to the block and press Enter.

## AI & human authorship attribution

Authorship labels apply to individual words or whole passages. Scribble marks typing as human writing and keeps the attribution attached to accepted agent suggestions.

<img src="./docs/assets/authorship.png" width="700" alt="A fictional post with a colour key: no highlight for original human wording, gray for AI rewording, yellow for AI writing with human input, and blue for entirely AI-generated text." />

The screenshots use fictional [editing](./docs/example-post.md) and [authorship](./docs/authorship-example.md) examples with illustrative labels. Use the optional renderer, styles and `AuthorshipControl` component for reader-facing highlights and tooltips, or provide your own. [Authorship setup](./docs/authorship.md).

## Setup

Requires Astro 7.4 or newer. The package is local and has not been published to npm.

Follow the [integration guide](./docs/integration.md#usage) to connect your Markdown renderer and configure the editable elements. Scribble automatically selects the agent session that started the dev server when its session ID is available. You can check the connection or choose another session in the quill app in Astro’s dev toolbar. The [agent contract](./AGENT_CONTRACT.md) documents how it receives requests and returns suggestions.

## Local development

Run `npm install`, then `npm run dev:example` to open the sample site.
`npm test` runs the package tests; `npm run build:example` checks the production example.

The toolbar quill is from [Feather](https://feathericons.com/), under the [MIT licence](./src/icons/LICENSE).
