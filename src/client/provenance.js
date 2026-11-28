// Provenance rules for editing, as one Tiptap extension:
// - text the user types is human; neighbouring words keep their authorship
// - internal copy/cut/paste and drag keep the authorship marks they carry
// - external paste is marked as agent text of unknown model until the user
//   picks its origin (the `onExternalPaste` callback opens that choice)
// - rendered artifacts (richBlock) cannot be deleted, duplicated or moved by
//   prose editing; only transactions tagged `h-rich-change` may change them
// Undo/redo restore marks with the text because marks live in the document.
import { isHistoryTransaction } from '@tiptap/pm/history';
import { Extension } from '@tiptap/core';
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import { Fragment, Slice } from '@tiptap/pm/model';
import { ReplaceStep, ReplaceAroundStep } from '@tiptap/pm/transform';

export const provenanceKey = new PluginKey('h-provenance');
export const PRESERVE = 'h-preserve-authorship';
export const RICH_CHANGE = 'h-rich-change';

const normalize = (text) => String(text || '').replace(/\s+/g, ' ').trim();

function richIds(doc) {
  const ids = [];
  doc.forEach((node) => {
    if (node.type.name === 'richBlock') ids.push(node.attrs.srcId);
    else if (node.type.name === 'authorshipSection')
      node.forEach((child) => child.type.name === 'richBlock' && ids.push(child.attrs.srcId));
  });
  return ids.join(' ');
}

export function withAuthorship(marks, authorship) {
  return authorship.addToSet(marks.filter((mark) => mark.type !== authorship.type));
}

// Relabels every text/inline node in a fragment.
export function relabel(fragment, authorship) {
  const nodes = [];
  fragment.forEach((node) => {
    if (node.isInline) nodes.push(node.mark(withAuthorship(node.marks, authorship)));
    else if (node.type.name === 'richBlock') return;
    else nodes.push(node.copy(relabel(node.content, authorship)));
  });
  return Fragment.fromArray(nodes);
}

function stripRich(fragment) {
  const nodes = [];
  fragment.forEach((node) => {
    if (node.type.name === 'richBlock') return;
    nodes.push(node.isLeaf || node.isText ? node : node.copy(stripRich(node.content)));
  });
  return Fragment.fromArray(nodes);
}

// Ranges in the final doc that a transaction's replace steps inserted.
export function insertedRanges(tr) {
  const ranges = [];
  tr.steps.forEach((step, index) => {
    if (!(step instanceof ReplaceStep) || step instanceof ReplaceAroundStep || !step.slice.size) return;
    const after = tr.mapping.slice(index + 1);
    const from = after.map(step.from, 1);
    const to = after.map(step.from + step.slice.size, -1);
    if (to > from) ranges.push({ from, to });
  });
  return ranges;
}

export const Provenance = Extension.create({
  name: 'provenance',
  addOptions: () => ({ onExternalPaste: null, onBlocked: null, defaultPaste: { kind: 'agent', model: '' } }),
  addStorage: () => ({ lastCopy: null }),
  addProseMirrorPlugins() {
    const { editor } = this;
    const storage = this.storage;
    const options = this.options;
    const human = () => editor.schema.marks.authorship.create({ kind: 'human', model: '' });
    const remember = (view) => {
      const slice = view.state.selection.content();
      storage.lastCopy = { text: normalize(slice.content.textBetween(0, slice.content.size, '\n\n', ' ')), at: Date.now() };
    };
    return [
      new Plugin({
        key: provenanceKey,
        filterTransaction(tr, state) {
          if (!tr.docChanged || tr.getMeta(RICH_CHANGE) || isHistoryTransaction(tr)) return true;
          if (richIds(state.doc) === richIds(tr.doc)) return true;
          options.onBlocked?.('Diagrams, figures and embeds are edited by asking the agent');
          return false;
        },
        appendTransaction(transactions, oldState, newState) {
          // IME composition bypasses handleTextInput; label what it inserted.
          const tr = newState.tr;
          transactions.forEach((step, index) => {
            if (!step.docChanged || step.getMeta('composition') === undefined || step.getMeta(PRESERVE)) return;
            for (const range of insertedRanges(step)) {
              let { from, to } = range;
              for (const later of transactions.slice(index + 1)) {
                from = later.mapping.map(from, 1);
                to = later.mapping.map(to, -1);
              }
              if (to > from) tr.addMark(from, to, human());
            }
          });
          return tr.docChanged ? tr.setMeta('addToHistory', false) : null;
        },
        props: {
          handleTextInput(view, from, to, text) {
            const { state } = view;
            const $from = state.doc.resolve(from);
            if (!$from.parent.inlineContent) return false;
            const marks = withAuthorship(state.storedMarks || (from === to ? $from.marks() : $from.marksAcross(state.doc.resolve(to)) || $from.marks()), human());
            const tr = state.tr.replaceWith(from, to, state.schema.text(text, marks));
            if (!tr.selection.empty && tr.selection.to === from + text.length)
              tr.setSelection(TextSelection.create(tr.doc, from + text.length));
            view.dispatch(tr.scrollIntoView());
            return true;
          },
          transformPasted(slice) {
            return new Slice(stripRich(slice.content), slice.openStart, slice.openEnd);
          },
          handlePaste(view, event, slice) {
            const text = normalize(event.clipboardData?.getData('text/plain'));
            const copy = storage.lastCopy;
            if (copy && text && copy.text === text && Date.now() - copy.at < 6 * 3600e3) return false;
            const { kind, model } = options.defaultPaste;
            const mark = view.state.schema.marks.authorship.create({ kind, model });
            const pasted = new Slice(relabel(slice.content, mark), slice.openStart, slice.openEnd);
            const from = view.state.selection.from;
            const tr = view.state.tr.replaceSelection(pasted).scrollIntoView().setMeta('paste', true).setMeta('uiEvent', 'paste');
            const to = tr.selection.from;
            view.dispatch(tr);
            options.onExternalPaste?.({ editor, from, to: Math.max(from, to) });
            return true;
          },
          handleDrop(view, event, slice, moved) {
            if (moved) return false;
            options.onBlocked?.('Paste external text instead of dropping it, so its origin can be recorded');
            return true;
          },
          handleDOMEvents: {
            copy: (view) => {
              remember(view);
              return false;
            },
            cut: (view) => {
              remember(view);
              return false;
            },
            dragstart: (view) => {
              remember(view);
              return false;
            },
          },
        },
      }),
    ];
  },
});
