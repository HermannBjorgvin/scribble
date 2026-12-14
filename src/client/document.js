import { comparableBreak } from '../schema.mjs';

// Markdown spelling and generated anchors are not edits. Content, provenance,
// links and rich source IDs must still match exactly during draft recovery.
export function recoveryDocument(node) {
  if (node.type === 'hardBreak') return comparableBreak(node);
  const next = { ...node };
  if (node.attrs) {
    next.attrs = { ...node.attrs };
    if (node.type === 'heading') delete next.attrs.id;
    if (node.type === 'authorshipSection') delete next.attrs.fence;
  }
  if (node.content) {
    next.content = node.content.map(recoveryDocument);
    if (node.type === 'paragraph' || node.type === 'heading') {
      // Splitting prose around an inserted block can leave boundary whitespace
      // which Markdown omits. Never normalize spaces inside code or text runs.
      next.content = next.content.map((child, index, content) => {
        if (child.type !== 'text' || child.marks?.some((mark) => mark.type === 'code')) return child;
        let text = child.text;
        if (index === 0) text = text.replace(/^\s+/, '');
        if (index === content.length - 1) text = text.replace(/\s+$/, '');
        return { ...child, text };
      }).filter((child) => child.type !== 'text' || child.text);
    }
  }
  return next;
}
