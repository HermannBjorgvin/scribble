# Scribble

Local-only Astro editor with a separate optional reader-facing authorship module.
Use Astro and Tiptap public APIs. Do not suppress native content reloads or inspect
private Astro/Vite caches. Keep editor, agent bridge and source markers out of
production builds; optional authorship controls are explicitly allowed there.

Run `npm test`, `npm run lint`, and `npm run build:example` for relevant changes.
Use the fictional example or temporary fixtures for browser tests, not consumer
posts. Browser checks must use CUA, not headless automation. Preserve consumer
source bytes and authorship during edits. `AGENT_CONTRACT.md` defines requests.

Do not publish to npm, add a remote, or push without instruction. The package is
private while it is developed locally. A neighbouring hermann.is repository may
consume it through a local file dependency; do not modify its posts as fixtures.
