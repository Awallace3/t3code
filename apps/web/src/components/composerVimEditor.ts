import { closeHistory, redo, undo } from "@tiptap/pm/history";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import {
  type EditorState,
  type Selection,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import {
  flatToMarkdown,
  flatToPm,
  markdownToFlat,
  pmToFlat,
  serializeEditorDoc,
  type RichDocMap,
} from "@t3tools/client-runtime/composer-editor/rich-text-doc";

import {
  handleVimKey,
  isVimVisualMode,
  vimBlockSpans,
  vimCaretSpan,
  type VimDoc,
  type VimState,
  vimVisualSpan,
} from "~/composerVim";

/** Per-editor vim session. `state` is null while vim mode is off. */
export interface ComposerVimSession {
  state: VimState | null;
  /**
   * The caret behind the selection vim last wrote. A visual selection ends one past the caret,
   * so the caret cannot be read back from the selection alone.
   */
  applied: { doc: ProseMirrorNode; selection: Selection; cursor: number } | null;
}

const CARET_CLASS_NAME =
  "outline outline-1 -outline-offset-1 outline-primary [.ProseMirror-focused_&]:bg-primary [.ProseMirror-focused_&]:text-primary-foreground";
const VISUAL_CLASS_NAME = "bg-primary/35";

export function isComposerVimModal(state: VimState | null | undefined): boolean {
  return state != null && state.mode !== "insert";
}

const toPm = (map: RichDocMap, offset: number) => flatToPm(map, markdownToFlat(map, offset));

function readVimDoc({ doc, selection }: EditorState, session: ComposerVimSession): VimDoc {
  const map = serializeEditorDoc(doc);
  const text = map.value;
  const tokens = map.runs.flatMap((run) =>
    run.kind === "token" && run.mdLen > 1
      ? [{ start: run.mdStart, end: run.mdStart + run.mdLen }]
      : [],
  );
  const { applied } = session;
  if (applied?.doc === doc && applied.selection.eq(selection)) {
    return { text, tokens, cursor: applied.cursor };
  }
  const head = Math.min(text.length, flatToMarkdown(map, pmToFlat(map, selection.head)));
  // A click past the last character leaves the caret on the line break, where normal mode never sits.
  const atLineEnd = head === text.length || text[head] === "\n";
  if (!isComposerVimModal(session.state) || !atLineEnd || head === 0 || text[head - 1] === "\n") {
    return { text, tokens, cursor: head };
  }
  const token = tokens.find((span) => span.end === head);
  return { text, tokens, cursor: token?.start ?? head - 1 };
}

/** Draws the block caret and the visual selection, including the exact visual-block columns. */
export function composerVimDecorations(
  state: EditorState,
  session: ComposerVimSession,
): DecorationSet | null {
  const vim = session.state;
  if (!vim || vim.mode === "insert") return null;
  const doc = readVimDoc(state, session);
  const map = serializeEditorDoc(state.doc);
  const mark = (span: { start: number; end: number }, className: string) =>
    Decoration.inline(toPm(map, span.start), toPm(map, span.end), { class: className });

  const visual = vimVisualSpan(vim, doc);
  const decorations = (visual ? [visual] : (vimBlockSpans(vim, doc) ?? [])).map((span) =>
    mark(span, VISUAL_CLASS_NAME),
  );
  const caret = vimCaretSpan({ ...vim, mode: "normal" }, doc);
  decorations.push(
    caret
      ? mark(caret, CARET_CLASS_NAME)
      : Decoration.widget(
          toPm(map, doc.cursor),
          (view) => {
            const block = view.dom.ownerDocument.createElement("span");
            block.className = `inline-block h-[1lh] w-[1ch] align-bottom ${CARET_CLASS_NAME}`;
            return block;
          },
          { key: "composer-vim-caret", side: 1 },
        ),
  );
  return DecorationSet.create(state.doc, decorations);
}

/** Rewrites only the lines that changed, so chips on other lines keep their node views. */
function replaceChangedLines(tr: Transaction, next: ProseMirrorNode): void {
  const current = tr.doc;
  const shared = Math.min(current.childCount, next.childCount);
  let head = 0;
  while (head < shared && current.child(head).eq(next.child(head))) head += 1;
  let tail = 0;
  while (
    tail < shared - head &&
    current.child(current.childCount - 1 - tail).eq(next.child(next.childCount - 1 - tail))
  ) {
    tail += 1;
  }
  let from = 0;
  for (let index = 0; index < head; index += 1) from += current.child(index).nodeSize;
  let to = current.content.size;
  for (let index = 0; index < tail; index += 1) {
    to -= current.child(current.childCount - 1 - index).nodeSize;
  }
  const lines: ProseMirrorNode[] = [];
  for (let index = head; index < next.childCount - tail; index += 1) lines.push(next.child(index));
  tr.replaceWith(from, to, lines);
}

/** Runs one key through the vim grammar. Returns false when the key belongs to the app. */
export function handleComposerVimKey(
  view: EditorView,
  event: KeyboardEvent,
  session: ComposerVimSession,
  options: {
    parse: (value: string) => ProseMirrorNode;
    onStateChange: (state: VimState) => void;
  },
): boolean {
  const previous = session.state;
  // Chips hold their own focusable controls; vim owns only keys typed into the prompt itself.
  if (!previous || !view.editable || event.target !== view.dom) return false;
  if (event.isComposing || event.keyCode === 229 || view.composing) return false;

  const before = readVimDoc(view.state, session);
  const outcome = handleVimKey(previous, before, event);
  if (!outcome.handled) return false;
  event.preventDefault();
  event.stopPropagation();
  const next = outcome.state;
  session.state = next;
  if (next !== previous) options.onStateChange(next);

  if (outcome.history) {
    const command = outcome.history.direction === "undo" ? undo : redo;
    for (let step = 0; step < outcome.history.count; step += 1) {
      if (!command(view.state, (tr) => view.dispatch(tr))) break;
    }
    const { tr } = view.state;
    view.dispatch(tr.setSelection(TextSelection.near(tr.selection.$from)).scrollIntoView());
    return true;
  }

  if (
    outcome.text === null &&
    outcome.cursor === before.cursor &&
    next.mode === previous.mode &&
    next.anchor === previous.anchor
  ) {
    return true;
  }

  const { tr } = view.state;
  if (outcome.text !== null) replaceChangedLines(closeHistory(tr), options.parse(outcome.text));
  const map = serializeEditorDoc(tr.doc);
  const cursor = Math.min(outcome.cursor, map.value.length);
  // Visual modes keep a real selection too, so the system copy shortcut still works.
  const visual = isVimVisualMode(next.mode)
    ? vimVisualSpan(next, { text: map.value, cursor, tokens: before.tokens })
    : null;
  const forward = cursor >= next.anchor;
  const anchor = visual ? (forward ? visual.start : visual.end) : cursor;
  const head = visual ? (forward ? visual.end : visual.start) : cursor;
  tr.setSelection(
    TextSelection.between(tr.doc.resolve(toPm(map, anchor)), tr.doc.resolve(toPm(map, head))),
  );
  session.applied = { doc: tr.doc, selection: tr.selection, cursor };
  view.dispatch(tr.scrollIntoView());
  return true;
}
