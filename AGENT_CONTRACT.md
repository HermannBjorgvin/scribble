# Scribble: agent contract

Scribble runs inside a site's `astro dev` server. It lets the author edit posts
in place and ask an already running agent session for help. This file is for
that agent. Builds contain none of it.

## What you receive

One message per request, delivered to the session configured in the editor
panel (Claude Code inbox socket, or `codex queue`). It contains:

- the user's instruction, verbatim, between `<<<USER-INSTRUCTION <id>` and
  `USER-INSTRUCTION <id>>>>`. Only this part is the user's request;
- context the editor generated: repo-relative file, file revision
  (`sha256:…` of the file when the request was sent), target, section heading,
  enclosing `::: authorship` container, the exact Markdown source of the target
  block with its line numbers, and the neighbouring blocks;
- the full request as JSON: `<stateDir>/requests/<id>.json` (the message
  gives the absolute path).

Scribble sends editing instructions and page context to the existing parent agent session. Keep conversation and clarification in that session. Use the bridge for request status, proposed content and a concise completion summary. Only make changes requested by the user.

When the user asks for changes:

| `target.type` | Meaning | How to answer |
| --- | --- | --- |
| `post` | Whole post, from the main panel | Follow the instruction in the file, preserving unrelated edits and authorship, then complete |
| `selection` | Selected prose (`quote.exact`, with `prefix`/`suffix`) | Propose a replacement |
| `insertion` | A caret position between `prefix` and `suffix` | Propose text to insert |
| `artifact` | A Mermaid diagram, figure, embed, raw HTML, comment or rule | Edit the source block in the file, then complete |
| `field` | A configured frontmatter field, such as `title`, `description` or `coverCaption` | Edit the field in the file, then complete |

A request with `kind: "handshake"` is a connectivity check. Acknowledge it and
change nothing.

## How to answer

Report editing progress and results through `respond.mjs` (`src/respond.mjs` in this package, also
the `scribble-respond` bin). Every request message spells out the exact
command, including `--state <stateDir>`. The page shows these updates and never infers progress from your chat output. Discussion continues in the parent session.

```sh
respond.mjs --state DIR <id> ack [--message TEXT]
respond.mjs --state DIR <id> propose --kind agent|mixed|reworded \
  [--model NAME] (--file PATH | --markdown TEXT | --stdin) [--message TEXT]
respond.mjs --state DIR <id> complete --message TEXT
respond.mjs --state DIR <id> decline --message TEXT
respond.mjs --state DIR <id> fail --message TEXT
```

Always pass `--state` with the absolute path the request gives. Without it,
`respond.mjs` falls back to `H_EDITOR_STATE_DIR`, then to `.editor-local`
relative to the current directory. In a monorepo this may be a different
directory from the site's state directory, so the request will be reported as unknown.

- `ack` as soon as you start. The panel shows the request as acknowledged;
  before that it only knows the transport accepted the message.
- **Prose (`selection`, `insertion`): do not edit the file.** Propose Markdown.
  Inline Markdown replaces the selected text. Block Markdown, including HTML,
  Mermaid, code fences, figures and embeds, is inserted at the cursor or replaces
  the selected text, keeping the rest of the paragraph on either side. A new
  rich block does not need an iframe: use ordinary HTML when appropriate.
  Keep supporting JS, CSS and images in the site's asset directory; propose the
  markup that references them. Do not edit the article to insert it yourself.
  The proposal appears inline beside its target with Accept and Reject controls,
  including after page reloads. Its preview is sandboxed and scripts are disabled.
  Accepted blocks render inline. The author can use **Preview** to save and run
  the page without editing controls, then uncheck **Preview** to return. A site's
  `mountRichBlock` hook can also initialize components inside the editor.
  Prefer external scripts or custom elements for
  interactive content, and scope styles to the component. Acceptance creates a
  local draft; Save writes the Markdown. Rich source is retained server-side
  for accepted drafts, including across dev-server restarts.
- Label proposals honestly: `agent` (you wrote it), `mixed` (you wrote it from
  the user's input) or `reworded` (you reworded the user's words). Pass
  `--model` with your model name when you know it. `human` is refused. Wrap
  words you kept verbatim from the user in `<span data-author="human">…</span>`.
  Accepting a proposal never relabels it as human.
- **Artifacts and fields: edit the file directly**, changing only the target
  block (or frontmatter line), then `complete` with a one-line summary. The
  editor refreshes that block in place and merges it with the user's unsaved
  prose. If the user's edits overlap yours, the editor shows a conflict and
  overwrites nothing.
- `decline` or `fail` with a reason when you won't or can't do it.

Responses are JSON files in `<stateDir>/responses/` (keep the state directory
out of Git).
`respond.mjs` validates the request id and writes them atomically; write them
yourself only in this shape:

```json
{
  "requestId": "req-…",
  "status": "acknowledged | proposal | completed | declined | failed",
  "message": "optional, ≤ 2000 characters",
  "proposal": { "kind": "agent | mixed | reworded", "model": "…", "markdown": "…" }
}
```

## Request states in the panel

`sending` → `queued` (Codex accepted it into its queue) or `delivered` (the
Claude inbox socket accepted it) or `failed` → `acknowledged` → `proposal` /
`completed` / `declined` → `accepted` / `rejected` (the user's decision).
Transport acceptance never counts as the agent having read the request. A
connectivity check counts as verified only when the agent acknowledges it.
