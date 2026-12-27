import { Extension } from "@tiptap/core";
import { closeHistory, isHistoryTransaction, redo, undo } from "@tiptap/pm/history";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import {
  type EditorState,
  Plugin,
  PluginKey,
  type Selection,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";

import { serializeEditorDoc } from "./richTextDoc.ts";
import { continueUndoGroup } from "./undoGrouping.ts";
import {
  handleVimKey,
  INITIAL_VIM_STATE,
  isVimVisualMode,
  vimBlockSpans,
  vimCaretSpan,
  type VimDoc,
  vimLastUnitStart,
  type VimMode,
  vimPendingLabel,
  vimRestingCursor,
  type VimState,
  type VimTokenSpan,
  vimVisualSpan,
} from "./vim.ts";

/**
 * Vim mode edits the prompt's Markdown source, so it needs the plain-text
 * schema: one paragraph per line, with nothing hidden from the caret.
 */

interface ComposerVimPluginState {
  readonly vim: VimState;
  /** The vim caret. The editor selection cannot say which end of a visual range moves. */
  readonly cursor: number;
}

export interface ComposerVimStatus {
  readonly mode: VimMode;
  /** A half-typed command such as `2d`. */
  readonly pending: string;
}

export const INITIAL_COMPOSER_VIM_STATUS: ComposerVimStatus = { mode: "insert", pending: "" };

const composerVimKey = new PluginKey<ComposerVimPluginState>("composer-vim");

interface PromptLayout {
  readonly text: string;
  readonly tokens: ReadonlyArray<VimTokenSpan>;
  readonly lines: ReadonlyArray<{
    readonly offset: number;
    /** Position of the paragraph; its content starts one after. */
    readonly pos: number;
    readonly node: ProseMirrorNode;
    readonly pieces: ReadonlyArray<{
      readonly offset: number;
      readonly length: number;
      readonly pos: number;
      readonly atom: boolean;
    }>;
  }>;
}

const layouts = new WeakMap<ProseMirrorNode, PromptLayout>();

function promptLayout(doc: ProseMirrorNode): PromptLayout {
  const cached = layouts.get(doc);
  if (cached) return cached;
  const map = serializeEditorDoc(doc);
  const tokenLengths = new Map(
    map.runs.filter((run) => run.kind === "token").map((run) => [run.pmPos, run.mdLen]),
  );
  const tokens: VimTokenSpan[] = [];
  let offset = 0;
  const lines: Array<PromptLayout["lines"][number]> = [];
  doc.forEach((node, pos, index) => {
    if (index > 0) offset += 1;
    const lineOffset = offset;
    const pieces: Array<PromptLayout["lines"][number]["pieces"][number]> = [];
    node.forEach((child, childOffset) => {
      const childPos = pos + 1 + childOffset;
      const length = child.isText ? child.nodeSize : (tokenLengths.get(childPos) ?? 1);
      pieces.push({ offset, length, pos: childPos, atom: !child.isText });
      if (!child.isText) tokens.push({ start: offset, end: offset + length });
      offset += length;
    });
    lines.push({ offset: lineOffset, pos, node, pieces });
  });
  const layout = { text: map.value, tokens, lines };
  layouts.set(doc, layout);
  return layout;
}

function lineAt(layout: PromptLayout, matches: (line: PromptLayout["lines"][number]) => boolean) {
  return layout.lines.findLast(matches) ?? layout.lines[0];
}

function positionAt(layout: PromptLayout, offset: number): number {
  const line = lineAt(layout, (candidate) => candidate.offset <= offset);
  if (!line) return 0;
  for (const piece of line.pieces) {
    if (offset < piece.offset + piece.length) {
      return piece.atom ? piece.pos : piece.pos + (offset - piece.offset);
    }
  }
  return line.pos + 1 + line.node.content.size;
}

function offsetAt(layout: PromptLayout, pos: number): number {
  const line = lineAt(layout, (candidate) => candidate.pos < pos);
  if (!line) return 0;
  let offset = line.offset;
  for (const piece of line.pieces) {
    if (pos <= piece.pos) break;
    offset = piece.offset + (piece.atom ? piece.length : Math.min(piece.length, pos - piece.pos));
  }
  return offset;
}

function vimDoc(layout: PromptLayout, cursor: number): VimDoc {
  return { text: layout.text, tokens: layout.tokens, cursor };
}

/** Back to typing, keeping what a vim user expects to outlive one prompt. */
function restarted(vim: VimState): VimState {
  return {
    ...INITIAL_VIM_STATE,
    register: vim.register,
    lastCharSearch: vim.lastCharSearch,
    lastChange: vim.lastChange,
  };
}

/** Follow a click, drag, undo, or outside rewrite that moved the caret without vim. */
function followSelection(
  previous: ComposerVimPluginState,
  doc: ProseMirrorNode,
  selection: Selection,
  fromHistory: boolean,
): ComposerVimPluginState {
  const layout = promptLayout(doc);
  const from = offsetAt(layout, selection.from);
  const vim = { ...previous.vim, pending: [], desiredColumn: null };
  if (selection.empty || fromHistory) {
    return {
      vim: { ...vim, mode: "normal" },
      cursor: vimRestingCursor(vimDoc(layout, from)),
    };
  }
  const last = vimLastUnitStart(vimDoc(layout, from), from, offsetAt(layout, selection.to));
  const backward = selection.head < selection.anchor;
  return {
    vim: {
      ...vim,
      mode: isVimVisualMode(vim.mode) ? vim.mode : "visual",
      anchor: backward ? last : from,
    },
    cursor: backward ? from : last,
  };
}

function vimDecorations(state: EditorState): DecorationSet | null {
  const current = composerVimKey.getState(state);
  if (!current || current.vim.mode === "insert") return null;
  const layout = promptLayout(state.doc);
  const doc = vimDoc(layout, current.cursor);
  const decorations: Decoration[] = [];
  const mark = (span: VimTokenSpan, className: string) => {
    decorations.push(
      Decoration.inline(positionAt(layout, span.start), positionAt(layout, span.end), {
        class: className,
      }),
    );
  };
  const visual = vimVisualSpan(current.vim, doc);
  for (const span of visual ? [visual] : (vimBlockSpans(current.vim, doc) ?? [])) {
    mark(span, "composer-vim-selection");
  }
  const caret = vimCaretSpan(current.vim, doc);
  if (caret) {
    mark(caret, "composer-vim-caret");
  } else {
    const line = lineAt(layout, (candidate) => candidate.offset <= current.cursor);
    if (line) {
      decorations.push(
        Decoration.node(line.pos, line.pos + line.node.nodeSize, {
          class: "composer-vim-caret-line",
        }),
      );
    }
  }
  return DecorationSet.create(state.doc, decorations);
}

export const ComposerVimExtension = Extension.create({
  name: "composer-vim",
  addProseMirrorPlugins() {
    return [
      new Plugin<ComposerVimPluginState>({
        key: composerVimKey,
        state: {
          init: () => ({ vim: INITIAL_VIM_STATE, cursor: 0 }),
          apply: (tr, previous) => {
            const next = tr.getMeta(composerVimKey) as ComposerVimPluginState | undefined;
            if (next) return next;
            const fromHistory = isHistoryTransaction(tr);
            // Sending clears the prompt, and the next message is typed, not commanded.
            if (tr.docChanged && !fromHistory && promptLayout(tr.doc).text === "") {
              return { vim: restarted(previous.vim), cursor: 0 };
            }
            if (previous.vim.mode === "insert" || !(tr.docChanged || tr.selectionSet)) {
              return previous;
            }
            return followSelection(previous, tr.doc, tr.selection, fromHistory);
          },
        },
        props: {
          decorations: vimDecorations,
          attributes: (state): Record<string, string> => {
            const mode = composerVimKey.getState(state)?.vim.mode ?? "insert";
            return mode === "insert" ? {} : { class: "composer-vim-modal", "data-vim-mode": mode };
          },
        },
      }),
    ];
  },
});

/** Null when the editor was built without vim mode. */
export function composerVimStatus(state: EditorState): ComposerVimStatus | null {
  const vim = composerVimKey.getState(state)?.vim;
  return vim ? { mode: vim.mode, pending: vimPendingLabel(vim) } : null;
}

/** Whether keys are commands right now, rather than text. */
export function isComposerVimModal(state: EditorState): boolean {
  const mode = composerVimKey.getState(state)?.vim.mode;
  return mode !== undefined && mode !== "insert";
}

/** Whether `tr` is typing that belongs to the vim command which opened insert mode. */
export function continuesComposerVimInsert(state: EditorState, tr: Transaction): boolean {
  return (
    tr.docChanged &&
    !tr.getMeta(composerVimKey) &&
    !isHistoryTransaction(tr) &&
    composerVimKey.getState(state)?.vim.insertSession != null
  );
}

/** A draft always opens ready to type. `from` carries the registers over from another draft. */
export function restartComposerVim(view: EditorView, from: EditorState): void {
  const vim = composerVimKey.getState(from)?.vim;
  if (!vim || !composerVimKey.getState(view.state)) return;
  view.dispatch(view.state.tr.setMeta(composerVimKey, { vim: restarted(vim), cursor: 0 }));
}

/** Rebuild only the lines that changed, so chips elsewhere keep their nodes and open state. */
function replacePrompt(
  tr: Transaction,
  layout: PromptLayout,
  text: string,
  buildDoc: (text: string) => ProseMirrorNode,
): void {
  const next = buildDoc(text);
  const before = layout.text.split("\n");
  const after = text.split("\n");
  if (before.length !== tr.doc.childCount || after.length !== next.childCount) {
    tr.replaceWith(0, tr.doc.content.size, next.content);
    return;
  }
  const shared = Math.min(before.length, after.length);
  let head = 0;
  while (head < shared && before[head] === after[head]) head += 1;
  let tail = 0;
  while (tail < shared - head && before.at(-1 - tail) === after.at(-1 - tail)) tail += 1;
  const lineStart = (index: number) => layout.lines[index]?.pos ?? tr.doc.content.size;
  const changed: ProseMirrorNode[] = [];
  for (let index = head; index < after.length - tail; index += 1) changed.push(next.child(index));
  tr.replaceWith(lineStart(head), lineStart(before.length - tail), changed);
}

function selectionFor(doc: ProseMirrorNode, vim: VimState, cursor: number): TextSelection {
  const layout = promptLayout(doc);
  // A real range lets the browser's copy and cut act on what is highlighted.
  const span = vimVisualSpan(vim, vimDoc(layout, cursor));
  if (!span) return TextSelection.create(doc, positionAt(layout, cursor));
  const start = positionAt(layout, span.start);
  const end = positionAt(layout, span.end);
  return cursor >= vim.anchor
    ? TextSelection.create(doc, start, end)
    : TextSelection.create(doc, end, start);
}

export interface ComposerVimKeyActions {
  readonly buildDoc: (text: string) => ProseMirrorNode;
  /** The composer's own keys: sending, prompt history. True when it used the key. */
  readonly onCommandKeyDown: (key: string, event: KeyboardEvent) => boolean;
}

/** Run a key through vim. True when vim used it and nothing else may. */
export function handleComposerVimKeyDown(
  view: EditorView,
  event: KeyboardEvent,
  actions: ComposerVimKeyActions,
): boolean {
  const current = composerVimKey.getState(view.state);
  if (!current || !view.editable) return false;
  if (event.isComposing || event.keyCode === 229 || view.composing) return false;
  // Chips hold buttons and fields that need their own keys.
  if (event.target instanceof Element && event.target.closest("button, input, textarea")) {
    return false;
  }
  const { vim } = current;
  // Typing must stay free of prompt-sized work, so only a key that can leave insert mode goes on.
  if (vim.mode === "insert" && event.key !== "Escape" && !(event.ctrlKey && event.key === "[")) {
    return false;
  }

  let { key } = event;
  if (vim.mode !== "insert") {
    const recallsPrompt =
      vim.mode === "normal" &&
      vim.pending.length === 0 &&
      (key === "ArrowUp" || key === "ArrowDown");
    if ((key === "Enter" || recallsPrompt) && actions.onCommandKeyDown(key, event)) return true;
    // An Enter that does not send must not type a line break into normal mode.
    if (key === "Enter") key = vim.pending.length > 0 ? "Escape" : "+";
  }

  const layout = promptLayout(view.state.doc);
  const cursor =
    vim.mode === "insert" ? offsetAt(layout, view.state.selection.head) : current.cursor;
  const outcome = handleVimKey(vim, vimDoc(layout, cursor), {
    key,
    ctrlKey: event.ctrlKey,
    metaKey: event.metaKey,
    altKey: event.altKey,
    shiftKey: event.shiftKey,
  });
  if (!outcome.handled) return event.key === "Enter";
  if (outcome.state === vim) return true;

  const { tr } = view.state;
  if (outcome.text !== null && outcome.text !== layout.text) {
    replacePrompt(tr, layout, outcome.text, actions.buildDoc);
  }
  const nextLayout = promptLayout(tr.doc);
  const nextCursor =
    outcome.state.mode === "insert"
      ? outcome.cursor
      : isVimVisualMode(outcome.state.mode)
        ? vimLastUnitStart(vimDoc(nextLayout, 0), outcome.cursor, outcome.cursor + 1)
        : vimRestingCursor(vimDoc(nextLayout, outcome.cursor));
  tr.setSelection(selectionFor(tr.doc, outcome.state, nextCursor));
  tr.setMeta(composerVimKey, { vim: outcome.state, cursor: nextCursor });
  // `u` takes back one whole command, together with whatever was typed after it.
  if (vim.insertSession && tr.docChanged) continueUndoGroup(tr);
  else if (tr.docChanged || outcome.state.insertSession !== vim.insertSession) closeHistory(tr);
  view.dispatch(tr.scrollIntoView());

  if (outcome.history) {
    const step = outcome.history.direction === "undo" ? undo : redo;
    for (let index = 0; index < outcome.history.count; index += 1) {
      if (!step(view.state, view.dispatch)) break;
    }
  }
  return true;
}
