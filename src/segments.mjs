import { createHash } from 'node:crypto';

// Stable identity for a top-level source block: the hash of its exact bytes.
export const sourceId = (raw) =>
  createHash('sha256').update(raw).digest('hex').slice(0, 16);

export function lineOffsets(text) {
  const offsets = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') offsets.push(i + 1);
  return offsets;
}

// Exact source of markdown-it lines [start, end), without the final newline.
export function lineSlice(text, offsets, start, end) {
  const to = end < offsets.length ? offsets[end] - 1 : text.length;
  return text.slice(offsets[start], Math.max(offsets[start], to));
}

// Block-level segments: top-level tokens and tokens directly inside
// `::: authorship` containers. Containers are segments that hold segments.
export function segmentTree(tokens, from = 0, to = tokens.length) {
  const segments = [];
  for (let i = from; i < to; i++) {
    const token = tokens[i];
    if (token.nesting === -1 || !token.block) continue;
    let end = i;
    if (token.nesting === 1) {
      end = i + 1;
      while (end < to && !(tokens[end].level === token.level && tokens[end].nesting === -1)) end++;
    }
    segments.push({
      token,
      start: i,
      end,
      children:
        token.type === 'container_authorship_open' ? segmentTree(tokens, i + 1, end) : null,
    });
    i = end;
  }
  return segments;
}

// markdown-it maps some blocks (lists) through their trailing blank line.
export function segmentLines(text, offsets, [start, end]) {
  while (end > start + 1 && !lineSlice(text, offsets, end - 1, end).trim()) end--;
  return [start, end];
}

// Wraps each prose-level source block in `<!--h-src:ID-->…<!--/h-src-->`
// comments so the editor can adopt the rendered DOM (diagrams, iframes)
// in place. Renderers call this in dev only; it returns a new token list.
export function insertSourceMarkers(tokens, source) {
  if (!tokens.length) return tokens;
  const Token = tokens[0].constructor;
  const offsets = lineOffsets(source);
  const marker = (content) => {
    const token = new Token('html_block', '', 0);
    token.content = content;
    return token;
  };
  const marked = [];
  let cursor = 0;
  const visit = (segments) => {
    for (const segment of segments) {
      if (segment.children) {
        visit(segment.children);
        continue;
      }
      marked.push(...tokens.slice(cursor, segment.start));
      const [start, end] = segmentLines(source, offsets, segment.token.map);
      marked.push(marker(`<!--h-src:${sourceId(lineSlice(source, offsets, start, end))}-->`));
      marked.push(...tokens.slice(segment.start, segment.end + 1));
      marked.push(marker('<!--/h-src-->'));
      cursor = segment.end + 1;
    }
  };
  visit(segmentTree(tokens));
  marked.push(...tokens.slice(cursor));
  return marked;
}
