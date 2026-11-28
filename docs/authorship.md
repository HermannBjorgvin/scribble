# Reader-facing authorship

The editor records authorship in Markdown. These optional exports display it on
published pages. They do not load Tiptap, the editor API or the agent bridge.

```astro
---
import { createAuthorshipRenderer } from '@hermannbjorgvin/scribble/authorship';
import AuthorshipControl from '@hermannbjorgvin/scribble/AuthorshipControl.astro';

const renderer = createAuthorshipRenderer({
  labels: { mixed: 'Written with my input' },
});
const { html } = renderer.renderContent(post.body, {
  authorship: post.data.authorship || 'human',
  model: post.data.model,
});
---
<AuthorshipControl target="#post" />
<article id="post" set:html={html} />
```

The component imports the default CSS and reader script. Highlights start off.
A sustained hover reveals the passage's attribution and surrounding paragraph;
turning on highlights also makes attributed paragraphs keyboard-inspectable.
Human text has no tooltip. Models appear only when recorded.

The legend uses solid, dotted and dashed marks as well as colour. Details are
available on touch and keyboard focus. Escape dismisses the tooltip. It follows
system light/dark preferences and supports forced colours.

## Styling it

Override these variables on a common ancestor of the article and controls:

```css
.my-post {
  --scribble-agent: #d9edff;
  --scribble-mixed: #fff0bb;
  --scribble-reworded: #eeeeee;
  --scribble-mark-text: #202020;
}
```

Define dark-mode values too if your site supports it. You can instead import just
`@hermannbjorgvin/scribble/authorship/styles.css`, call `initAuthorship()` from
`@hermannbjorgvin/scribble/authorship/client`, or supply your own reader UI.
The annotations use `data-provenance-kind` and `data-provenance`. Colour choices
are presentation, not part of the stored authorship information.

`AuthorshipControl` accepts `target` (a CSS selector), `label`, and a `labels`
object with `human`, `reworded`, `mixed`, and `agent` entries for the legend.
Use a distinct target for each article. Do not mount two controls on one target.

## Rendering

`createAuthorshipRenderer()` returns `renderContent`, `attributed`, `provenance`,
`escape`, and the configured markdown-it instance, `md`. Its optional `configure(md)`
callback can add your own rendering rules. `renderContent()` returns `html`,
`headings` and plain reading `text`.

It understands Scribble's authorship containers and inline spans. HTML is trusted
source authored in your repository; this renderer is not an HTML sanitizer.
Diagrams and interactive elements remain the site's responsibility. For editing,
pass `insertSourceMarkers` as `transformTokens` only during development; see the
complete working example in `examples/basic`.
