/**
 * Vim editing as a pure function of prompt text, caret and key. Offsets index the Markdown the
 * composer stores. An inline token is one caret stop, so no edit can leave half of a mention.
 */

export type VimMode = "insert" | "normal" | "visual" | "visual-line" | "visual-block";

/** Half-open span of an atomic inline token in the expanded prompt string. */
export interface VimTokenSpan {
  readonly start: number;
  readonly end: number;
}

export interface VimDoc {
  readonly text: string;
  readonly cursor: number;
  readonly tokens: readonly VimTokenSpan[];
}

type VimRegisterKind = "char" | "line" | "block";

interface VimRegister {
  readonly text: string;
  readonly kind: VimRegisterKind;
}

interface VimCharSearch {
  readonly kind: "f" | "F" | "t" | "T";
  readonly char: string;
}

/** The last change, replayed by `.`. `insert` is the text typed after it. */
interface VimChange {
  readonly body: readonly string[];
  readonly count: number | null;
  readonly insert: string | null;
}

interface VimInsertSession {
  readonly text: string;
  readonly cursor: number;
  readonly body: readonly string[] | null;
  readonly count: number | null;
  /** Block-insert replication target: other line indices and the column. */
  readonly block: { readonly lines: readonly number[]; readonly column: number } | null;
  /** `3ix` types the text three times; `3ox` opens three lines. */
  readonly repeat: VimInsertRepeat;
}

interface VimInsertRepeat {
  readonly count: number;
  readonly separator: string;
}

export interface VimState {
  readonly mode: VimMode;
  /** Fixed end of a visual selection. */
  readonly anchor: number;
  /** Keys of a command still being typed, e.g. `["2", "d"]`. */
  readonly pending: readonly string[];
  readonly register: VimRegister;
  readonly lastCharSearch: VimCharSearch | null;
  readonly lastChange: VimChange | null;
  readonly insertSession: VimInsertSession | null;
  /** Column `j`/`k` try to keep across short lines; `$` keeps to the line end with Infinity. */
  readonly desiredColumn: number | null;
}

export interface VimKeyOutcome {
  /** True when the key was consumed and the DOM event must be prevented. */
  readonly handled: boolean;
  readonly state: VimState;
  /** Next prompt text, or null when the text did not change. */
  readonly text: string | null;
  readonly cursor: number;
  /** Editor history request, replacing the engine's own undo stack. */
  readonly history: { readonly direction: "undo" | "redo"; readonly count: number } | null;
}

export interface VimKeyEvent {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
}

const ESC_TOKEN = "<Esc>";
const CTRL_V_TOKEN = "<C-v>";
const CTRL_R_TOKEN = "<C-r>";
const MAX_COUNT = 9999;
/** The composer's message limit: a huge count must not build text no one can send. */
const MAX_REPEATED_LENGTH = 120_000;
const INDENT = "  ";
const NO_REPEAT: VimInsertRepeat = { count: 1, separator: "" };

const EMPTY_REGISTER: VimRegister = { text: "", kind: "char" };

/** The composer is a text box first: vim mode opens where typing works. */
export const INITIAL_VIM_STATE: VimState = {
  mode: "insert",
  anchor: 0,
  pending: [],
  register: EMPTY_REGISTER,
  lastCharSearch: null,
  lastChange: null,
  insertSession: null,
  desiredColumn: null,
};

export function vimModeLabel(mode: VimMode): string {
  switch (mode) {
    case "insert":
      return "INSERT";
    case "normal":
      return "NORMAL";
    case "visual":
      return "VISUAL";
    case "visual-line":
      return "V-LINE";
    case "visual-block":
      return "V-BLOCK";
  }
}

export function isVimVisualMode(mode: VimMode): boolean {
  return mode === "visual" || mode === "visual-line" || mode === "visual-block";
}

/** The partial command to show beside the mode label, e.g. `2d`. */
export function vimPendingLabel(state: VimState): string {
  return state.pending.join("");
}

/**
 * Word motions see four classes. `token` is an inline token: the whole span
 * reads as one run, so `w` steps over a mention in one go and `diw` takes the
 * chip whole instead of the `@` in front of it.
 */
type CharClass = "blank" | "word" | "punct" | "token";

const WORD_CHAR = /[\p{L}\p{N}_]/u;

function charClass(char: string | undefined): CharClass {
  if (char === undefined) return "blank";
  if (char === " " || char === "\t" || char === "\n" || char === "\r") return "blank";
  return WORD_CHAR.test(char) ? "word" : "punct";
}

function bigCharClass(char: string | undefined): CharClass {
  return charClass(char) === "blank" ? "blank" : "word";
}

function lineStartAt(text: string, index: number): number {
  // lastIndexOf clamps a negative start to 0, which would find a newline that opens the text.
  return index <= 0 ? 0 : text.lastIndexOf("\n", index - 1) + 1;
}

function lineEndAt(text: string, index: number): number {
  const newline = text.indexOf("\n", index);
  return newline === -1 ? text.length : newline;
}

function firstNonBlankAt(text: string, index: number): number {
  const start = lineStartAt(text, index);
  const end = lineEndAt(text, index);
  let cursor = start;
  while (cursor < end && (text[cursor] === " " || text[cursor] === "\t")) cursor += 1;
  return cursor;
}

function lineStartOffsets(text: string): number[] {
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "\n") starts.push(index + 1);
  }
  return starts;
}

function lineIndexAt(text: string, index: number): number {
  let line = 0;
  for (let cursor = 0; cursor < index && cursor < text.length; cursor += 1) {
    if (text[cursor] === "\n") line += 1;
  }
  return line;
}

function repeatedCount(text: string, count: number): number {
  return Math.max(1, Math.min(count, Math.floor(MAX_REPEATED_LENGTH / Math.max(1, text.length))));
}

/** Apply a motion `count` times, stopping once it can move no further. */
function repeatStep(from: number, count: number, step: (at: number) => number): number {
  let at = from;
  for (let index = 0; index < count; index += 1) {
    const next = step(at);
    if (next === at) break;
    at = next;
  }
  return at;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function tokenAt(doc: VimDoc, index: number): VimTokenSpan | null {
  return doc.tokens.find((token) => token.start <= index && index < token.end) ?? null;
}

// Hermes has no Intl.Segmenter. This covers flags, joined and toned emoji, and combining marks.
const GRAPHEME = /\p{RI}\p{RI}|\P{M}(?:\p{M}|\p{Emoji_Modifier}|\u200D\P{M})*/gu;

/** What one caret stop covers: a whole inline token, or one user-perceived character. */
function unitAt(doc: VimDoc, index: number): VimTokenSpan {
  const { text } = doc;
  if (index >= text.length) return { start: index, end: index };
  const token = tokenAt(doc, index);
  if (token) return token;
  // Below U+0300 nothing combines, so ordinary text skips the segmenter.
  if (text[index]! < "\u0300" && (text[index + 1] ?? "") < "\u0300") {
    return { start: index, end: index + 1 };
  }
  if (text[index] === "\n") return { start: index, end: index + 1 };
  const lineStart = lineStartAt(text, index);
  for (const match of text.slice(lineStart, lineEndAt(text, index)).matchAll(GRAPHEME)) {
    const start = lineStart + match.index;
    const end = start + match[0].length;
    if (index < end) return start <= index ? { start, end } : { start: index, end: start };
  }
  return { start: index, end: index + 1 };
}

function stepRight(doc: VimDoc, index: number, limit: number, count: number): number {
  return repeatStep(index, count, (at) => (at < limit ? Math.min(limit, unitAt(doc, at).end) : at));
}

function stepLeft(doc: VimDoc, index: number, limit: number, count: number): number {
  return repeatStep(index, count, (at) =>
    at > limit ? Math.max(limit, unitAt(doc, at - 1).start) : at,
  );
}

function classify(doc: VimDoc, index: number, big: boolean): CharClass {
  if (tokenAt(doc, index)) return "token";
  return big ? bigCharClass(doc.text[index]) : charClass(doc.text[index]);
}

function snapForward(doc: VimDoc, index: number): number {
  const unit = unitAt(doc, index);
  return unit.start < index ? unit.end : index;
}

function snapBackward(doc: VimDoc, index: number): number {
  return unitAt(doc, index).start;
}

function touchesToken(doc: VimDoc, start: number, end: number): boolean {
  return doc.tokens.some((token) => token.start < end && token.end > start);
}

/** Widen `[start, end)` so it never covers part of an inline token or character. */
function widenOverUnits(doc: VimDoc, start: number, end: number): { start: number; end: number } {
  return { start: snapBackward(doc, start), end: snapForward(doc, end) };
}

/**
 * Normal mode sits *on* a character, so the caret never rests on the line
 * break. `forward` picks which edge of an inline token a caret that landed
 * inside one snaps to, so a forward motion still makes progress.
 */
function clampNormalCursor(doc: VimDoc, index: number, forward = false): number {
  const bounded = clamp(index, 0, doc.text.length);
  const start = lineStartAt(doc.text, bounded);
  const end = lineEndAt(doc.text, bounded);
  const limit = Math.max(start, end - 1);
  const limited = clamp(bounded, start, limit);
  const snapped = forward ? snapForward(doc, limited) : snapBackward(doc, limited);
  return snapped > limit ? snapBackward(doc, limit) : snapped;
}

/** Where a caret placed from outside vim, such as by a click or undo, rests in normal mode. */
export function vimRestingCursor(doc: VimDoc): number {
  return clampNormalCursor(doc, doc.cursor);
}

/** The last caret stop inside `[start, end)`. */
export function vimLastUnitStart(doc: VimDoc, start: number, end: number): number {
  return end > start ? Math.max(start, snapBackward(doc, end - 1)) : start;
}

type MotionType =
  | "left"
  | "right"
  | "down"
  | "up"
  | "lineStart"
  | "firstNonBlank"
  | "lineEnd"
  | "lineDown"
  | "nextLine"
  | "previousLine"
  | "wordStart"
  | "wordBack"
  | "wordEnd"
  | "bigWordStart"
  | "bigWordBack"
  | "bigWordEnd"
  | "gotoLine"
  | "fileEnd"
  | "paragraphBack"
  | "paragraphForward"
  | "matchPair"
  | "charSearch"
  | "charSearchRepeat"
  | "charSearchReverse";

interface MotionSpec {
  readonly type: MotionType;
  readonly count: number | null;
  readonly search?: VimCharSearch;
}

type MotionEval =
  | { readonly kind: "char"; readonly to: number; readonly inclusive: boolean }
  | {
      readonly kind: "line";
      readonly firstLine: number;
      readonly lastLine: number;
      readonly to: number;
    }
  | null;

const MOTION_KEYS: Record<string, MotionType> = {
  h: "left",
  l: "right",
  " ": "right",
  j: "down",
  k: "up",
  "0": "lineStart",
  "^": "firstNonBlank",
  $: "lineEnd",
  _: "lineDown",
  "+": "nextLine",
  "-": "previousLine",
  w: "wordStart",
  W: "bigWordStart",
  b: "wordBack",
  B: "bigWordBack",
  e: "wordEnd",
  E: "bigWordEnd",
  G: "fileEnd",
  "{": "paragraphBack",
  "}": "paragraphForward",
  "%": "matchPair",
};

/** An empty line counts as a word for `w` and `b`. */
function isEmptyLineAt(text: string, index: number): boolean {
  return text[index] === "\n" && (index === 0 || text[index - 1] === "\n");
}

function nextWordStart(doc: VimDoc, index: number, big: boolean): number {
  const length = doc.text.length;
  let cursor = index;
  const startClass = classify(doc, cursor, big);
  if (startClass !== "blank") {
    while (cursor < length && classify(doc, cursor, big) === startClass) cursor += 1;
  }
  while (cursor < length && classify(doc, cursor, big) === "blank") {
    if (cursor > index && isEmptyLineAt(doc.text, cursor)) return cursor;
    cursor += 1;
  }
  return cursor;
}

function previousWordStart(doc: VimDoc, index: number, big: boolean): number {
  let cursor = index - 1;
  while (cursor >= 0 && classify(doc, cursor, big) === "blank") {
    if (isEmptyLineAt(doc.text, cursor)) return cursor;
    cursor -= 1;
  }
  if (cursor < 0) return 0;
  const runClass = classify(doc, cursor, big);
  while (cursor >= 0 && classify(doc, cursor, big) === runClass) cursor -= 1;
  return cursor + 1;
}

function nextWordEnd(doc: VimDoc, index: number, big: boolean): number {
  const length = doc.text.length;
  let cursor = index + 1;
  while (cursor < length && classify(doc, cursor, big) === "blank") cursor += 1;
  if (cursor >= length) return Math.max(0, length - 1);
  const runClass = classify(doc, cursor, big);
  while (cursor + 1 < length && classify(doc, cursor + 1, big) === runClass) cursor += 1;
  return cursor;
}

function isBlankLine(text: string, lineStart: number): boolean {
  return lineEndAt(text, lineStart) === lineStart;
}

function paragraphForward(text: string, index: number): number {
  const starts = lineStartOffsets(text);
  const line = lineIndexAt(text, index);
  for (let next = line + 1; next < starts.length; next += 1) {
    const start = starts[next]!;
    if (isBlankLine(text, start)) return start;
  }
  return text.length;
}

function paragraphBack(text: string, index: number): number {
  const starts = lineStartOffsets(text);
  const line = lineIndexAt(text, index);
  for (let previous = line - 1; previous >= 0; previous -= 1) {
    const start = starts[previous]!;
    if (isBlankLine(text, start)) return start;
  }
  return 0;
}

const BRACKET_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
];

function matchingBracket(text: string, index: number): number | null {
  const lineEnd = lineEndAt(text, index);
  let sourceIndex = -1;
  for (let cursor = index; cursor < lineEnd; cursor += 1) {
    const char = text[cursor]!;
    if (BRACKET_PAIRS.some(([open, close]) => char === open || char === close)) {
      sourceIndex = cursor;
      break;
    }
  }
  if (sourceIndex === -1) return null;

  const char = text[sourceIndex]!;
  const forwardPair = BRACKET_PAIRS.find(([open]) => open === char);
  if (forwardPair) {
    let depth = 0;
    for (let cursor = sourceIndex + 1; cursor < text.length; cursor += 1) {
      if (text[cursor] === forwardPair[0]) depth += 1;
      else if (text[cursor] === forwardPair[1]) {
        if (depth === 0) return cursor;
        depth -= 1;
      }
    }
    return null;
  }

  const backwardPair = BRACKET_PAIRS.find(([, close]) => close === char)!;
  let depth = 0;
  for (let cursor = sourceIndex - 1; cursor >= 0; cursor -= 1) {
    if (text[cursor] === backwardPair[1]) depth += 1;
    else if (text[cursor] === backwardPair[0]) {
      if (depth === 0) return cursor;
      depth -= 1;
    }
  }
  return null;
}

function findChar(
  text: string,
  index: number,
  search: VimCharSearch,
  count: number,
): number | null {
  const lineStart = lineStartAt(text, index);
  const lineEnd = lineEndAt(text, index);
  const forward = search.kind === "f" || search.kind === "t";
  let cursor = index;
  let found = -1;
  for (let hit = 0; hit < count; hit += 1) {
    let next = -1;
    if (forward) {
      for (let scan = cursor + 1; scan < lineEnd; scan += 1) {
        if (text[scan] === search.char) {
          next = scan;
          break;
        }
      }
    } else {
      for (let scan = cursor - 1; scan >= lineStart; scan -= 1) {
        if (text[scan] === search.char) {
          next = scan;
          break;
        }
      }
    }
    if (next === -1) return null;
    cursor = next;
    found = next;
  }
  if (found === -1) return null;
  if (search.kind === "t") return found - 1;
  if (search.kind === "T") return found + 1;
  return found;
}

function reverseCharSearch(search: VimCharSearch): VimCharSearch {
  const kind =
    search.kind === "f" ? "F" : search.kind === "F" ? "f" : search.kind === "t" ? "T" : "t";
  return { kind, char: search.char };
}

function columnOf(text: string, index: number): number {
  return index - lineStartAt(text, index);
}

function offsetInLine(text: string, lineIndex: number, column: number): number {
  const starts = lineStartOffsets(text);
  const start = starts[clamp(lineIndex, 0, starts.length - 1)]!;
  return Math.min(start + column, lineEndAt(text, start));
}

function evalMotion(
  doc: VimDoc,
  state: VimState,
  spec: MotionSpec,
  operator: "d" | "c" | "y" | null,
): MotionEval {
  const { text } = doc;
  const cursor = doc.cursor;
  const count = Math.min(spec.count ?? 1, MAX_COUNT);
  const lineStart = lineStartAt(text, cursor);
  const lineEnd = lineEndAt(text, cursor);
  const line = lineIndexAt(text, cursor);
  const lastLine = lineStartOffsets(text).length - 1;

  switch (spec.type) {
    case "left":
      return { kind: "char", to: stepLeft(doc, cursor, lineStart, count), inclusive: false };
    case "right":
      return { kind: "char", to: stepRight(doc, cursor, lineEnd, count), inclusive: false };
    case "down": {
      const target = Math.min(lastLine, line + count);
      if (operator && target === line) return null;
      const column = state.desiredColumn ?? columnOf(text, cursor);
      return {
        kind: "line",
        firstLine: line,
        lastLine: target,
        to: offsetInLine(text, target, column),
      };
    }
    case "up": {
      const target = Math.max(0, line - count);
      if (operator && target === line) return null;
      const column = state.desiredColumn ?? columnOf(text, cursor);
      return {
        kind: "line",
        firstLine: target,
        lastLine: line,
        to: offsetInLine(text, target, column),
      };
    }
    case "lineStart":
      return { kind: "char", to: lineStart, inclusive: false };
    case "firstNonBlank":
      return { kind: "char", to: firstNonBlankAt(text, cursor), inclusive: false };
    case "lineEnd": {
      const target = Math.min(lastLine, line + count - 1);
      return { kind: "char", to: lineEndAt(text, offsetInLine(text, target, 0)), inclusive: false };
    }
    case "lineDown": {
      const target = Math.min(lastLine, line + count - 1);
      return {
        kind: "line",
        firstLine: line,
        lastLine: target,
        to: firstNonBlankAt(text, offsetInLine(text, target, 0)),
      };
    }
    case "nextLine":
    case "previousLine": {
      const target = clamp(spec.type === "nextLine" ? line + count : line - count, 0, lastLine);
      if (target === line) return null;
      return {
        kind: "line",
        firstLine: Math.min(line, target),
        lastLine: Math.max(line, target),
        to: firstNonBlankAt(text, offsetInLine(text, target, 0)),
      };
    }
    case "wordStart":
    case "bigWordStart": {
      const big = spec.type === "bigWordStart";
      // `cw` on a non-blank behaves like `ce`: vim's oldest special case.
      if (operator === "c" && classify(doc, cursor, big) !== "blank") {
        // Step in from just before the caret, so `cw` on a word's last letter stops there.
        const first = nextWordEnd(doc, cursor - 1, big);
        const end = repeatStep(first, count - 1, (at) => nextWordEnd(doc, at, big));
        return { kind: "char", to: end, inclusive: true };
      }
      let lastWord = cursor;
      const to = repeatStep(cursor, count, (at) => {
        lastWord = at;
        return nextWordStart(doc, at, big);
      });
      // An operator never eats the line break after the last word it covers.
      const wordLineEnd = lineEndAt(text, lastWord);
      return { kind: "char", to: operator ? Math.min(to, wordLineEnd) : to, inclusive: false };
    }
    case "wordBack":
    case "bigWordBack": {
      const big = spec.type === "bigWordBack";
      const to = repeatStep(cursor, count, (at) => previousWordStart(doc, at, big));
      return { kind: "char", to, inclusive: false };
    }
    case "wordEnd":
    case "bigWordEnd": {
      const big = spec.type === "bigWordEnd";
      const to = repeatStep(cursor, count, (at) => nextWordEnd(doc, at, big));
      return { kind: "char", to, inclusive: true };
    }
    case "gotoLine": {
      const target = clamp((spec.count ?? 1) - 1, 0, lastLine);
      return {
        kind: "line",
        firstLine: Math.min(line, target),
        lastLine: Math.max(line, target),
        to: firstNonBlankAt(text, offsetInLine(text, target, 0)),
      };
    }
    case "fileEnd": {
      const target = spec.count === null ? lastLine : clamp(spec.count - 1, 0, lastLine);
      return {
        kind: "line",
        firstLine: Math.min(line, target),
        lastLine: Math.max(line, target),
        to: firstNonBlankAt(text, offsetInLine(text, target, 0)),
      };
    }
    case "paragraphBack": {
      const to = repeatStep(cursor, count, (at) => paragraphBack(text, at));
      return { kind: "char", to, inclusive: false };
    }
    case "paragraphForward": {
      const to = repeatStep(cursor, count, (at) => paragraphForward(text, at));
      return { kind: "char", to, inclusive: false };
    }
    case "matchPair": {
      // Counts are meaningless here, and vim consumes them without moving.
      if (spec.count !== null) return null;
      const to = matchingBracket(text, cursor);
      return to === null ? null : { kind: "char", to, inclusive: true };
    }
    case "charSearch": {
      const search = spec.search;
      if (!search) return null;
      const to = findChar(text, cursor, search, count);
      return to === null
        ? null
        : { kind: "char", to, inclusive: search.kind === "f" || search.kind === "t" };
    }
    case "charSearchRepeat":
    case "charSearchReverse": {
      const last = state.lastCharSearch;
      if (!last) return null;
      const search = spec.type === "charSearchRepeat" ? last : reverseCharSearch(last);
      // `t.` parks beside its target, so a repeat has to look past it to move at all.
      const beside =
        search.kind === "t" && text[cursor + 1] === search.char
          ? cursor + 1
          : search.kind === "T" && text[cursor - 1] === search.char
            ? cursor - 1
            : cursor;
      const to = findChar(text, beside, search, count);
      return to === null
        ? null
        : { kind: "char", to, inclusive: search.kind === "f" || search.kind === "t" };
    }
  }
}

interface OperatorRange {
  readonly start: number;
  readonly end: number;
  readonly linewise: boolean;
}

function motionRange(doc: VimDoc, evaluated: MotionEval): OperatorRange | null {
  if (!evaluated) return null;
  if (evaluated.kind === "line") {
    const starts = lineStartOffsets(doc.text);
    const start = starts[clamp(evaluated.firstLine, 0, starts.length - 1)]!;
    const end = lineEndAt(doc.text, starts[clamp(evaluated.lastLine, 0, starts.length - 1)]!);
    return { start, end, linewise: true };
  }
  const { to, inclusive } = evaluated;
  if (to >= doc.cursor) {
    return { start: doc.cursor, end: inclusive ? unitAt(doc, to).end : to, linewise: false };
  }
  return { start: to, end: inclusive ? unitAt(doc, doc.cursor).end : doc.cursor, linewise: false };
}

interface TextObjectSpec {
  readonly around: boolean;
  readonly object: string;
  readonly count: number | null;
}

const QUOTE_OBJECTS = new Set(['"', "'", "`"]);
const BRACKET_OBJECTS: Record<string, readonly [string, string]> = {
  "(": ["(", ")"],
  ")": ["(", ")"],
  b: ["(", ")"],
  "[": ["[", "]"],
  "]": ["[", "]"],
  "{": ["{", "}"],
  "}": ["{", "}"],
  B: ["{", "}"],
};

const VIM_TEXT_OBJECTS: ReadonlySet<string> = new Set([
  "w",
  "W",
  ...QUOTE_OBJECTS,
  ...Object.keys(BRACKET_OBJECTS),
]);

function wordObject(
  doc: VimDoc,
  cursor: number,
  big: boolean,
  around: boolean,
  count: number,
): OperatorRange | null {
  const { text } = doc;
  if (text.length === 0) return null;
  const runClass = classify(doc, cursor, big);
  let start = cursor;
  while (start > 0 && text[start - 1] !== "\n" && classify(doc, start - 1, big) === runClass) {
    start -= 1;
  }
  let end = cursor;
  while (
    end + 1 < text.length &&
    text[end + 1] !== "\n" &&
    classify(doc, end + 1, big) === runClass
  ) {
    end += 1;
  }
  for (let extra = 1; extra < count; extra += 1) {
    if (end + 1 >= text.length || text[end + 1] === "\n") break;
    const nextClass = classify(doc, end + 1, big);
    let scan = end + 1;
    while (
      scan + 1 < text.length &&
      text[scan + 1] !== "\n" &&
      classify(doc, scan + 1, big) === nextClass
    ) {
      scan += 1;
    }
    end = scan;
  }
  if (around) {
    if (runClass === "blank") {
      if (end + 1 < text.length && text[end + 1] !== "\n") {
        const nextClass = classify(doc, end + 1, big);
        let scan = end + 1;
        while (
          scan + 1 < text.length &&
          text[scan + 1] !== "\n" &&
          classify(doc, scan + 1, big) === nextClass
        ) {
          scan += 1;
        }
        end = scan;
      }
    } else {
      let scan = end;
      while (scan + 1 < text.length && text[scan + 1] === " ") scan += 1;
      if (scan > end) {
        end = scan;
      } else {
        let back = start;
        while (back > 0 && text[back - 1] === " ") back -= 1;
        start = back;
      }
    }
  }
  return { start, end: end + 1, linewise: false };
}

function quoteObject(
  text: string,
  cursor: number,
  quote: string,
  around: boolean,
): OperatorRange | null {
  const lineStart = lineStartAt(text, cursor);
  const lineEnd = lineEndAt(text, cursor);
  const positions: number[] = [];
  for (let scan = lineStart; scan < lineEnd; scan += 1) {
    if (text[scan] !== quote) continue;
    let backslashes = 0;
    for (let back = scan - 1; back >= lineStart && text[back] === "\\"; back -= 1) backslashes += 1;
    if (backslashes % 2 === 1) continue;
    positions.push(scan);
  }
  const pairs: Array<readonly [number, number]> = [];
  for (let index = 0; index + 1 < positions.length; index += 2) {
    pairs.push([positions[index]!, positions[index + 1]!]);
  }
  // The pair the caret is inside, else the next one on the line — vim's rule.
  const target =
    pairs.find(([open, close]) => open <= cursor && cursor <= close) ??
    pairs.find(([open]) => open > cursor);
  if (!target) return null;
  const [open, close] = target;
  return around
    ? { start: open, end: close + 1, linewise: false }
    : { start: open + 1, end: close, linewise: false };
}

function bracketObject(
  text: string,
  cursor: number,
  pair: readonly [string, string],
  around: boolean,
): OperatorRange | null {
  const [open, close] = pair;
  let openIndex = -1;
  if (text[cursor] === open) {
    openIndex = cursor;
  } else {
    let depth = 0;
    for (let scan = text[cursor] === close ? cursor - 1 : cursor; scan >= 0; scan -= 1) {
      if (text[scan] === close) depth += 1;
      else if (text[scan] === open) {
        if (depth === 0) {
          openIndex = scan;
          break;
        }
        depth -= 1;
      }
    }
  }
  if (openIndex === -1) return null;

  let depth = 0;
  let closeIndex = -1;
  for (let scan = openIndex + 1; scan < text.length; scan += 1) {
    if (text[scan] === open) depth += 1;
    else if (text[scan] === close) {
      if (depth === 0) {
        closeIndex = scan;
        break;
      }
      depth -= 1;
    }
  }
  if (closeIndex === -1) return null;
  return around
    ? { start: openIndex, end: closeIndex + 1, linewise: false }
    : { start: openIndex + 1, end: closeIndex, linewise: false };
}

function evalTextObject(doc: VimDoc, spec: TextObjectSpec): OperatorRange | null {
  const count = Math.min(spec.count ?? 1, MAX_COUNT);
  if (spec.object === "w" || spec.object === "W") {
    return wordObject(doc, doc.cursor, spec.object === "W", spec.around, count);
  }
  // Counted delimiter objects mean "the Nth enclosing pair", which this
  // engine does not track; vim users get a cancelled operator, not a guess.
  if (count !== 1) return null;
  if (QUOTE_OBJECTS.has(spec.object)) {
    return quoteObject(doc.text, doc.cursor, spec.object, spec.around);
  }
  const pair = BRACKET_OBJECTS[spec.object];
  return pair ? bracketObject(doc.text, doc.cursor, pair, spec.around) : null;
}

type OperatorTarget =
  | { readonly kind: "motion"; readonly motion: MotionSpec }
  | { readonly kind: "object"; readonly object: TextObjectSpec }
  | { readonly kind: "line"; readonly count: number | null };

type Action =
  | { readonly type: "motion"; readonly motion: MotionSpec }
  | {
      readonly type: "operator";
      readonly operator: "d" | "c" | "y";
      readonly target: OperatorTarget;
    }
  | { readonly type: "select"; readonly object: TextObjectSpec }
  | {
      readonly type: "simple";
      readonly name: string;
      readonly count: number | null;
      readonly char?: string;
    };

type ParseResult =
  | { readonly status: "incomplete" }
  | { readonly status: "invalid" }
  | {
      readonly status: "ok";
      readonly action: Action;
      readonly count: number | null;
      readonly body: readonly string[];
    };

const INCOMPLETE: ParseResult = { status: "incomplete" };
const INVALID: ParseResult = { status: "invalid" };

const NORMAL_SIMPLE_KEYS = new Set([
  "x",
  "X",
  "D",
  "C",
  "Y",
  "J",
  "p",
  "P",
  "~",
  "u",
  "s",
  "S",
  ".",
  CTRL_R_TOKEN,
  "i",
  "I",
  "a",
  "A",
  "o",
  "O",
  "v",
  "V",
  CTRL_V_TOKEN,
]);

const VISUAL_SIMPLE_KEYS = new Set([
  "d",
  "x",
  "y",
  "c",
  "s",
  "D",
  "X",
  "Y",
  "C",
  "S",
  "o",
  "O",
  "v",
  "V",
  CTRL_V_TOKEN,
  "I",
  "A",
  "~",
  "u",
  "U",
  "J",
  "p",
  "P",
  ">",
  "<",
]);

/** Visual commands that leave the text alone, and so keep what `.` repeats. */
const VISUAL_READ_ONLY_KEYS = new Set(["v", "V", CTRL_V_TOKEN, "o", "O", "y", "Y"]);

function parseCount(
  tokens: readonly string[],
  index: number,
): { count: number | null; next: number } {
  let cursor = index;
  let digits = "";
  while (cursor < tokens.length) {
    const token = tokens[cursor];
    if (token === undefined) break;
    const isDigit = digits === "" ? token >= "1" && token <= "9" : token >= "0" && token <= "9";
    if (!isDigit) break;
    digits += token;
    cursor += 1;
  }
  return { count: digits === "" ? null : Math.min(Number(digits), MAX_COUNT), next: cursor };
}

type MotionParse =
  | { readonly status: "incomplete" | "invalid" }
  | { readonly status: "ok"; readonly motion: MotionSpec; readonly length: number };

function parseMotionAt(body: readonly string[], index: number, count: number | null): MotionParse {
  const head = body[index];
  if (head === undefined) return { status: "incomplete" };
  if (head === "g") {
    const second = body[index + 1];
    if (second === undefined) return { status: "incomplete" };
    if (second === "g") return { status: "ok", motion: { type: "gotoLine", count }, length: 2 };
    return { status: "invalid" };
  }
  if (head === "f" || head === "F" || head === "t" || head === "T") {
    const char = body[index + 1];
    if (char === undefined) return { status: "incomplete" };
    if (char.length !== 1) return { status: "invalid" };
    return {
      status: "ok",
      motion: { type: "charSearch", count, search: { kind: head, char } },
      length: 2,
    };
  }
  if (head === ";") return { status: "ok", motion: { type: "charSearchRepeat", count }, length: 1 };
  if (head === ",")
    return { status: "ok", motion: { type: "charSearchReverse", count }, length: 1 };
  const type = MOTION_KEYS[head];
  if (!type) return { status: "invalid" };
  return { status: "ok", motion: { type, count }, length: 1 };
}

function multiplyCounts(outer: number | null, inner: number | null): number | null {
  if (outer === null && inner === null) return null;
  return Math.min((outer ?? 1) * (inner ?? 1), MAX_COUNT);
}

function parseOperator(
  body: readonly string[],
  operator: "d" | "c" | "y",
  prefixCount: number | null,
): ParseResult {
  const { count: innerCount, next } = parseCount(body, 1);
  const head = body[next];
  if (head === undefined) return INCOMPLETE;
  const count = multiplyCounts(prefixCount, innerCount);

  if (head === operator) {
    return {
      status: "ok",
      action: { type: "operator", operator, target: { kind: "line", count } },
      count,
      body: body.slice(0, next + 1),
    };
  }
  if (head === "i" || head === "a") {
    const object = body[next + 1];
    if (object === undefined) return INCOMPLETE;
    if (!VIM_TEXT_OBJECTS.has(object)) return INVALID;
    return {
      status: "ok",
      action: {
        type: "operator",
        operator,
        target: { kind: "object", object: { around: head === "a", object, count } },
      },
      count,
      body: body.slice(0, next + 2),
    };
  }
  const motion = parseMotionAt(body, next, count);
  if (motion.status !== "ok") return motion.status === "incomplete" ? INCOMPLETE : INVALID;
  return {
    status: "ok",
    action: { type: "operator", operator, target: { kind: "motion", motion: motion.motion } },
    count,
    body: body.slice(0, next + motion.length),
  };
}

function parseCommand(mode: VimMode, tokens: readonly string[]): ParseResult {
  const { count, next } = parseCount(tokens, 0);
  const body = tokens.slice(next);
  const head = body[0];
  if (head === undefined) return INCOMPLETE;

  const visual = isVimVisualMode(mode);

  if (!visual && (head === "d" || head === "c" || head === "y")) {
    return parseOperator(body, head, count);
  }
  if (!visual && head === "g") {
    const second = body[1];
    if (second === undefined) return INCOMPLETE;
    if (second === "g") {
      return {
        status: "ok",
        action: { type: "motion", motion: { type: "gotoLine", count } },
        count,
        body: body.slice(0, 2),
      };
    }
    if (second === "J") {
      return {
        status: "ok",
        action: { type: "simple", name: "gJ", count },
        count,
        body: body.slice(0, 2),
      };
    }
    return INVALID;
  }
  if (!visual && (head === ">" || head === "<")) {
    if (body[1] === undefined) return INCOMPLETE;
    if (body[1] !== head) return INVALID;
    return {
      status: "ok",
      action: { type: "simple", name: head, count },
      count,
      body: body.slice(0, 2),
    };
  }
  if (visual && (head === "i" || head === "a")) {
    const object = body[1];
    if (object === undefined) return INCOMPLETE;
    if (!VIM_TEXT_OBJECTS.has(object)) return INVALID;
    return {
      status: "ok",
      action: { type: "select", object: { around: head === "a", object, count } },
      count,
      body: body.slice(0, 2),
    };
  }
  if (head === "r") {
    const char = body[1];
    if (char === undefined) return INCOMPLETE;
    if (char.length !== 1) return INVALID;
    return {
      status: "ok",
      action: { type: "simple", name: "r", count, char },
      count,
      body: body.slice(0, 2),
    };
  }

  const simpleKeys = visual ? VISUAL_SIMPLE_KEYS : NORMAL_SIMPLE_KEYS;
  if (simpleKeys.has(head)) {
    return {
      status: "ok",
      action: { type: "simple", name: head, count },
      count,
      body: [head],
    };
  }

  const motion = parseMotionAt(body, 0, count);
  if (motion.status !== "ok") return motion.status === "incomplete" ? INCOMPLETE : INVALID;
  return {
    status: "ok",
    action: { type: "motion", motion: motion.motion },
    count,
    body: body.slice(0, motion.length),
  };
}

interface ExecResult {
  readonly state: VimState;
  readonly text: string | null;
  readonly cursor: number;
  readonly history: { readonly direction: "undo" | "redo"; readonly count: number } | null;
}

interface ExecContext {
  readonly body: readonly string[];
  readonly count: number | null;
  readonly record: boolean;
}

function replaceRange(text: string, start: number, end: number, insert: string): string {
  return text.slice(0, start) + insert + text.slice(end);
}

function docAt(text: string, cursor: number, tokens: readonly VimTokenSpan[]): VimDoc {
  return { text, cursor, tokens };
}

/** Full-line span of a linewise range, including the line break that ends it. */
function linewiseSpan(text: string, range: OperatorRange): { start: number; end: number } {
  if (range.end < text.length) return { start: range.start, end: range.end + 1 };
  if (range.start > 0) return { start: range.start - 1, end: range.end };
  return { start: range.start, end: range.end };
}

function registerFor(text: string, range: OperatorRange, kind: VimRegisterKind): VimRegister {
  const slice = text.slice(range.start, range.end);
  return kind === "line" ? { text: `${slice}\n`, kind } : { text: slice, kind };
}

function blockRows(doc: VimDoc, state: VimState): Array<{ start: number; end: number }> {
  const { text } = doc;
  const starts = lineStartOffsets(text);
  const anchorLine = lineIndexAt(text, state.anchor);
  const cursorLine = lineIndexAt(text, doc.cursor);
  const firstLine = Math.min(anchorLine, cursorLine);
  const lastLine = Math.max(anchorLine, cursorLine);
  const anchorColumn = columnOf(text, state.anchor);
  const cursorColumn = state.desiredColumn ?? columnOf(text, doc.cursor);
  const firstColumn = Math.min(anchorColumn, cursorColumn);
  const lastColumn = Math.max(anchorColumn, cursorColumn);
  const rows: Array<{ start: number; end: number }> = [];
  for (let line = firstLine; line <= lastLine; line += 1) {
    const lineStart = starts[line];
    if (lineStart === undefined) continue;
    const lineEnd = lineEndAt(text, lineStart);
    const start = Math.min(lineStart + firstColumn, lineEnd);
    const end = Math.min(lineStart + lastColumn + 1, lineEnd);
    if (end > start) rows.push(widenOverUnits(doc, start, end));
  }
  return rows;
}

function visualCharRange(doc: VimDoc, state: VimState): OperatorRange {
  const start = Math.min(state.anchor, doc.cursor);
  const end = unitAt(doc, Math.max(state.anchor, doc.cursor)).end;
  return { ...widenOverUnits(doc, start, end), linewise: false };
}

function visualLineRange(doc: VimDoc, state: VimState): OperatorRange {
  const low = Math.min(state.anchor, doc.cursor);
  const high = Math.max(state.anchor, doc.cursor);
  return { start: lineStartAt(doc.text, low), end: lineEndAt(doc.text, high), linewise: true };
}

/** What a visual selection covers. A block is many spans, so `vimBlockSpans` reports it instead. */
export function vimVisualSpan(state: VimState, doc: VimDoc): { start: number; end: number } | null {
  if (state.mode !== "visual" && state.mode !== "visual-line") return null;
  const range =
    state.mode === "visual-line" ? visualLineRange(doc, state) : visualCharRange(doc, state);
  return { start: range.start, end: range.end };
}

/**
 * One span per line of a visual-block rectangle, in the order the lines
 * appear. Exactly the text a block operator would touch, so a client can
 * paint the rectangle instead of approximating it. Lines too short to reach
 * the block's first column contribute nothing, matching what an edit does.
 */
export function vimBlockSpans(
  state: VimState,
  doc: VimDoc,
): ReadonlyArray<{ start: number; end: number }> | null {
  if (state.mode !== "visual-block") return null;
  return blockRows(doc, state);
}

/**
 * The character the block caret covers, or null in insert mode and on an empty
 * line, where there is no character to cover.
 */
export function vimCaretSpan(state: VimState, doc: VimDoc): { start: number; end: number } | null {
  if (state.mode === "insert") return null;
  const cursor = clamp(doc.cursor, 0, doc.text.length);
  if (cursor >= lineEndAt(doc.text, cursor)) return null;
  return unitAt(doc, cursor);
}

function unchanged(state: VimState, doc: VimDoc): ExecResult {
  return { state, text: null, cursor: doc.cursor, history: null };
}

/** Rewrite text around inline tokens: changing a token would rewrite the path it stands for. */
function mapOutsideTokens(
  doc: VimDoc,
  start: number,
  end: number,
  map: (text: string) => string,
): string {
  let result = "";
  let at = start;
  for (const token of doc.tokens) {
    if (token.end <= start || token.start >= end) continue;
    result += map(doc.text.slice(at, token.start)) + doc.text.slice(token.start, token.end);
    at = token.end;
  }
  return result + map(doc.text.slice(at, end));
}

function indentLines(
  text: string,
  range: OperatorRange,
  direction: ">" | "<",
  levels: number,
): string {
  const depth = INDENT.repeat(repeatedCount(INDENT, levels));
  const lines = text
    .slice(range.start, range.end)
    .split("\n")
    .map((line) => {
      if (direction === ">") return line ? depth + line : line;
      const leading = line.length - line.trimStart().length;
      return line.slice(Math.min(leading, depth.length));
    });
  return replaceRange(text, range.start, range.end, lines.join("\n"));
}

function toggleCase(text: string): string {
  let result = "";
  for (const char of text) {
    const upper = char.toUpperCase();
    result += char === upper ? char.toLowerCase() : upper;
  }
  return result;
}

/** `J` / `gJ`. Returns null when there is no following line to pull up. */
function joinLines(
  doc: VimDoc,
  count: number,
  keepSpacing: boolean,
): { text: string; cursor: number } | null {
  let text = doc.text;
  let cursor = doc.cursor;
  let joined = false;
  for (let step = 0; step < Math.max(1, count - 1); step += 1) {
    const lineEnd = lineEndAt(text, cursor);
    if (lineEnd >= text.length) break;
    let nextStart = lineEnd + 1;
    if (!keepSpacing) {
      while (nextStart < text.length && (text[nextStart] === " " || text[nextStart] === "\t")) {
        nextStart += 1;
      }
    }
    // Vim pads the seam with one space, except before a `)`, after existing
    // trailing whitespace, or when the line being pulled up is empty.
    const separator =
      keepSpacing ||
      lineEnd === lineStartAt(text, lineEnd) ||
      text[lineEnd - 1] === " " ||
      text[nextStart] === ")" ||
      nextStart >= text.length ||
      text[nextStart] === "\n"
        ? ""
        : " ";
    text = replaceRange(text, lineEnd, nextStart, separator);
    cursor = lineEnd;
    joined = true;
  }
  return joined ? { text, cursor } : null;
}

function recordChange(state: VimState, ctx: ExecContext): VimState {
  return ctx.record
    ? { ...state, lastChange: { body: ctx.body, count: ctx.count, insert: null } }
    : state;
}

function openInsertState(
  state: VimState,
  sessionText: string,
  at: number,
  block: { readonly lines: readonly number[]; readonly column: number } | null,
  ctx: ExecContext,
  repeat: VimInsertRepeat = NO_REPEAT,
): VimState {
  return {
    ...state,
    mode: "insert",
    insertSession: {
      text: sessionText,
      cursor: at,
      body: ctx.record ? ctx.body : null,
      count: ctx.count,
      block,
      repeat,
    },
  };
}

function linewiseRangeFor(doc: VimDoc, count: number): OperatorRange {
  const starts = lineStartOffsets(doc.text);
  const line = lineIndexAt(doc.text, doc.cursor);
  const lastLine = Math.min(starts.length - 1, line + count - 1);
  return {
    start: starts[line]!,
    end: lineEndAt(doc.text, starts[lastLine]!),
    linewise: true,
  };
}

function applyOperator(
  base: VimState,
  doc: VimDoc,
  operator: "d" | "c" | "y",
  range: OperatorRange,
  ctx: ExecContext,
): ExecResult {
  const kind: VimRegisterKind = range.linewise ? "line" : "char";
  // Yank what a delete would take: whole tokens, never the clipped half of one.
  const covered = range.linewise
    ? range
    : { ...range, ...widenOverUnits(doc, range.start, range.end) };

  if (operator === "y") {
    const register = registerFor(doc.text, covered, kind);
    if (register.text.length === 0) return unchanged(base, doc);
    const cursor = range.linewise
      ? clampNormalCursor(doc, doc.cursor)
      : clampNormalCursor(doc, Math.min(doc.cursor, range.start));
    return { state: { ...base, register }, text: null, cursor, history: null };
  }

  // A linewise change empties the lines but leaves one to type on.
  const span = range.linewise && operator === "d" ? linewiseSpan(doc.text, range) : range;
  const widened = widenOverUnits(doc, span.start, span.end);
  const register = registerFor(doc.text, covered, kind);

  if (operator === "c") {
    const text = replaceRange(doc.text, widened.start, widened.end, "");
    return {
      state: openInsertState({ ...base, register }, text, widened.start, null, ctx),
      text,
      cursor: widened.start,
      history: null,
    };
  }

  if (widened.end <= widened.start) return unchanged(base, doc);
  const text = replaceRange(doc.text, widened.start, widened.end, "");
  const target = range.linewise
    ? firstNonBlankAt(text, Math.min(widened.start, text.length))
    : widened.start;
  return {
    state: recordChange({ ...base, register }, ctx),
    text,
    cursor: clampNormalCursor(docAt(text, target, []), target),
    history: null,
  };
}

function executeMotion(base: VimState, doc: VimDoc, motion: MotionSpec): ExecResult {
  const lastCharSearch = motion.search ?? base.lastCharSearch;
  const evaluated = evalMotion(doc, base, motion, null);
  const vertical = motion.type === "down" || motion.type === "up";
  const desiredColumn = vertical ? (base.desiredColumn ?? columnOf(doc.text, doc.cursor)) : null;
  const state = {
    ...base,
    lastCharSearch,
    desiredColumn: motion.type === "lineEnd" ? Infinity : desiredColumn,
  };
  if (!evaluated) return { state, text: null, cursor: doc.cursor, history: null };
  const forward = evaluated.to >= doc.cursor;
  return {
    state,
    text: null,
    cursor: clampNormalCursor(doc, evaluated.to, forward),
    history: null,
  };
}

function executeOperator(
  base: VimState,
  doc: VimDoc,
  operator: "d" | "c" | "y",
  target: OperatorTarget,
  ctx: ExecContext,
): ExecResult {
  let range: OperatorRange | null;
  let lastCharSearch = base.lastCharSearch;

  if (target.kind === "line") {
    range = linewiseRangeFor(doc, Math.min(target.count ?? 1, MAX_COUNT));
  } else if (target.kind === "object") {
    range = evalTextObject(doc, target.object);
  } else {
    lastCharSearch = target.motion.search ?? lastCharSearch;
    range = motionRange(doc, evalMotion(doc, base, target.motion, operator));
  }

  const state = { ...base, lastCharSearch, desiredColumn: null };
  if (!range || range.end < range.start) return unchanged(state, doc);
  return applyOperator(state, doc, operator, range, ctx);
}

function repeatInsert(text: string, repeat: VimInsertRepeat): string {
  if (!text && !repeat.separator) return text;
  const count = repeatedCount(repeat.separator + text, repeat.count);
  return text + (repeat.separator + text).repeat(count - 1);
}

function repeatLastChange(base: VimState, doc: VimDoc, count: number | null): ExecResult {
  const change = base.lastChange;
  if (!change) return unchanged(base, doc);
  const effectiveCount = count ?? change.count;
  const tokens = [...(effectiveCount === null ? [] : [...String(effectiveCount)]), ...change.body];
  const parsed = parseCommand("normal", tokens);
  if (parsed.status !== "ok") return unchanged(base, doc);

  const replayed = execute({ ...base, pending: [] }, doc, parsed.action, {
    body: parsed.body,
    count: parsed.count,
    record: false,
  });
  const keepChange = (state: VimState): VimState => ({
    ...state,
    lastChange: { ...change, count: effectiveCount },
  });

  if (replayed.state.mode !== "insert") {
    return { ...replayed, state: keepChange(replayed.state) };
  }

  // The replayed command opened an insert session; retype what was typed then.
  const text = replayed.text ?? doc.text;
  const repeat = replayed.state.insertSession?.repeat ?? NO_REPEAT;
  const insert = repeatInsert(change.insert ?? "", repeat);
  const nextText = replaceRange(text, replayed.cursor, replayed.cursor, insert);
  const end = replayed.cursor + insert.length;
  const target = Math.max(lineStartAt(nextText, end), end - 1);
  return {
    state: keepChange({
      ...replayed.state,
      mode: "normal",
      insertSession: null,
      desiredColumn: null,
    }),
    text: nextText,
    cursor: clampNormalCursor(docAt(nextText, target, []), target),
    history: null,
  };
}

function executeNormalSimple(
  base: VimState,
  doc: VimDoc,
  action: Extract<Action, { type: "simple" }>,
  ctx: ExecContext,
): ExecResult {
  const { text } = doc;
  const cursor = doc.cursor;
  const count = Math.min(action.count ?? 1, MAX_COUNT);
  const lineStart = lineStartAt(text, cursor);
  const lineEnd = lineEndAt(text, cursor);
  const state = { ...base, desiredColumn: null };

  const enterInsertAt = (at: number): ExecResult => ({
    state: openInsertState(state, text, at, null, ctx, { count, separator: "" }),
    text: null,
    cursor: at,
    history: null,
  });

  const deleteSpan = (start: number, end: number, linewise: boolean): ExecResult => {
    if (end <= start) return unchanged(state, doc);
    const range: OperatorRange = { start, end, linewise };
    return applyOperator(state, doc, "d", range, ctx);
  };

  switch (action.name) {
    case "i":
      return enterInsertAt(cursor);
    case "I":
      return enterInsertAt(firstNonBlankAt(text, cursor));
    case "a":
      return enterInsertAt(stepRight(doc, cursor, lineEnd, 1));
    case "A":
      return enterInsertAt(lineEnd);
    case "o": {
      const nextText = replaceRange(text, lineEnd, lineEnd, "\n");
      return {
        state: openInsertState(state, nextText, lineEnd + 1, null, ctx, {
          count,
          separator: "\n",
        }),
        text: nextText,
        cursor: lineEnd + 1,
        history: null,
      };
    }
    case "O": {
      const nextText = replaceRange(text, lineStart, lineStart, "\n");
      return {
        state: openInsertState(state, nextText, lineStart, null, ctx, {
          count,
          separator: "\n",
        }),
        text: nextText,
        cursor: lineStart,
        history: null,
      };
    }
    case "v":
    case "V":
    case CTRL_V_TOKEN: {
      const mode: VimMode =
        action.name === "v" ? "visual" : action.name === "V" ? "visual-line" : "visual-block";
      return { state: { ...state, mode, anchor: cursor }, text: null, cursor, history: null };
    }
    case "u":
      return { state, text: null, cursor, history: { direction: "undo", count } };
    case CTRL_R_TOKEN:
      return { state, text: null, cursor, history: { direction: "redo", count } };
    case "x":
      return deleteSpan(cursor, stepRight(doc, cursor, lineEnd, count), false);
    case "X":
      return deleteSpan(stepLeft(doc, cursor, lineStart, count), cursor, false);
    case "D":
      return deleteSpan(cursor, lineEnd, false);
    case "C":
      return applyOperator(state, doc, "c", { start: cursor, end: lineEnd, linewise: false }, ctx);
    case "s":
      return applyOperator(
        state,
        doc,
        "c",
        { start: cursor, end: stepRight(doc, cursor, lineEnd, count), linewise: false },
        ctx,
      );
    case "S":
      return applyOperator(state, doc, "c", linewiseRangeFor(doc, count), ctx);
    case "Y":
      return applyOperator(state, doc, "y", linewiseRangeFor(doc, count), ctx);
    case "J":
    case "gJ": {
      const joined = joinLines(doc, Math.max(2, count), action.name === "gJ");
      if (!joined) return unchanged(state, doc);
      return {
        state: recordChange(state, ctx),
        text: joined.text,
        cursor: clampNormalCursor(docAt(joined.text, joined.cursor, []), joined.cursor),
        history: null,
      };
    }
    case "~": {
      const end = stepRight(doc, cursor, lineEnd, count);
      if (end <= cursor || touchesToken(doc, cursor, end)) return unchanged(state, doc);
      const nextText = replaceRange(text, cursor, end, toggleCase(text.slice(cursor, end)));
      return {
        state: recordChange(state, ctx),
        text: nextText,
        cursor: clampNormalCursor(docAt(nextText, end, []), end),
        history: null,
      };
    }
    case "r": {
      const char = action.char;
      const last = stepRight(doc, cursor, lineEnd, count - 1);
      const end = stepRight(doc, last, lineEnd, 1);
      const enough = count === 1 || stepRight(doc, cursor, lineEnd, count - 2) < last;
      if (!char || end <= last || !enough || touchesToken(doc, cursor, end)) {
        return unchanged(state, doc);
      }
      const nextText = replaceRange(text, cursor, end, char.repeat(count));
      return {
        state: recordChange(state, ctx),
        text: nextText,
        cursor: clampNormalCursor(docAt(nextText, cursor, []), cursor + count - 1),
        history: null,
      };
    }
    case ">":
    case "<": {
      const nextText = indentLines(text, linewiseRangeFor(doc, count), action.name, 1);
      if (nextText === text) return unchanged(state, doc);
      return {
        state: recordChange(state, ctx),
        text: nextText,
        cursor: firstNonBlankAt(nextText, lineStart),
        history: null,
      };
    }
    case "p":
    case "P":
      return putRegister(state, doc, action.name === "p", count, ctx);
    case ".":
      return repeatLastChange(base, doc, action.count);
    default:
      return unchanged(state, doc);
  }
}

function putRegister(
  state: VimState,
  doc: VimDoc,
  after: boolean,
  requestedCount: number,
  ctx: ExecContext,
): ExecResult {
  const { register } = state;
  if (register.text.length === 0) return unchanged(state, doc);
  const count = repeatedCount(register.text, requestedCount);
  const { text } = doc;
  const cursor = doc.cursor;
  const lineStart = lineStartAt(text, cursor);
  const lineEnd = lineEndAt(text, cursor);

  if (register.kind === "line") {
    const body = register.text.repeat(count);
    const at = after ? lineEnd : lineStart;
    const inserted = after ? `\n${body.slice(0, -1)}` : body;
    const nextText = replaceRange(text, at, at, inserted);
    const target = firstNonBlankAt(nextText, after ? at + 1 : at);
    return {
      state: recordChange(state, ctx),
      text: nextText,
      cursor: clampNormalCursor(docAt(nextText, target, []), target),
      history: null,
    };
  }

  if (register.kind === "block") {
    const rows = register.text.split("\n");
    const starts = lineStartOffsets(text);
    const startLine = lineIndexAt(text, cursor);
    const column = columnOf(text, cursor) + (after ? 1 : 0);
    let nextText = text;
    let firstAt: number | null = null;
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const rowLineStart = starts[startLine + index];
      // A block put never invents lines the prompt does not have.
      if (rowLineStart === undefined) continue;
      const at = Math.min(rowLineStart + column, lineEndAt(text, rowLineStart));
      if (snapBackward(doc, at) !== at) continue;
      nextText = replaceRange(nextText, at, at, rows[index]!.repeat(count));
      if (index === 0) firstAt = at;
    }
    if (nextText === text || firstAt === null) return unchanged(state, doc);
    return {
      state: recordChange(state, ctx),
      text: nextText,
      cursor: clampNormalCursor(docAt(nextText, firstAt, []), firstAt),
      history: null,
    };
  }

  const at = after ? stepRight(doc, cursor, lineEnd, 1) : snapBackward(doc, cursor);
  const inserted = register.text.repeat(count);
  const nextText = replaceRange(text, at, at, inserted);
  // Vim rests on the last character put, or on the first when the text spans lines.
  const target = inserted.includes("\n") ? at : at + inserted.length - 1;
  return {
    state: recordChange(state, ctx),
    text: nextText,
    cursor: clampNormalCursor(docAt(nextText, target, []), target),
    history: null,
  };
}

function blockInsertPlan(
  doc: VimDoc,
  state: VimState,
  column: number,
): { at: number; lines: number[] } {
  const { text } = doc;
  const starts = lineStartOffsets(text);
  const firstLine = Math.min(lineIndexAt(text, state.anchor), lineIndexAt(text, doc.cursor));
  const lastLine = Math.max(lineIndexAt(text, state.anchor), lineIndexAt(text, doc.cursor));
  const lines: number[] = [];
  for (let line = firstLine + 1; line <= lastLine; line += 1) {
    const lineStartOffset = starts[line];
    if (lineStartOffset === undefined) continue;
    // Vim pads short lines for `A`; this engine skips them instead of
    // inventing whitespace the user never typed.
    // `$A` has no column to miss: it appends at every line's own end.
    if (Number.isFinite(column) && lineStartOffset + column > lineEndAt(text, lineStartOffset)) {
      continue;
    }
    lines.push(line);
  }
  const firstStart = starts[firstLine] ?? 0;
  return { at: Math.min(firstStart + column, lineEndAt(text, firstStart)), lines };
}

function executeVisualSimple(
  base: VimState,
  doc: VimDoc,
  action: Extract<Action, { type: "simple" }>,
): ExecResult {
  const { text } = doc;
  const cursor = doc.cursor;
  const name = action.name;
  // Visual edits are never dot-repeatable: replaying one against a different
  // selection would mangle unrelated text, so `.` keeps doing nothing.
  const state: VimState = {
    ...base,
    desiredColumn: null,
    lastChange: VISUAL_READ_ONLY_KEYS.has(name) ? base.lastChange : null,
  };
  const visualCtx: ExecContext = { body: [], count: null, record: false };

  if (name === "v" || name === "V" || name === CTRL_V_TOKEN) {
    const target: VimMode = name === "v" ? "visual" : name === "V" ? "visual-line" : "visual-block";
    if (base.mode === target) {
      return {
        state: { ...state, mode: "normal" },
        text: null,
        cursor: clampNormalCursor(doc, cursor),
        history: null,
      };
    }
    // Keep the column so `$` then Ctrl+V still reaches every line's end.
    return {
      state: { ...state, mode: target, desiredColumn: base.desiredColumn },
      text: null,
      cursor,
      history: null,
    };
  }

  if (name === "o" || name === "O") {
    return {
      state: { ...state, anchor: cursor },
      text: null,
      cursor: clampNormalCursor(doc, base.anchor),
      history: null,
    };
  }

  if (name === "I" || name === "A") {
    if (base.mode !== "visual-block") return unchanged(state, doc);
    const anchorColumn = columnOf(text, base.anchor);
    const cursorColumn = base.desiredColumn ?? columnOf(text, cursor);
    const column =
      name === "I"
        ? Math.min(anchorColumn, cursorColumn)
        : Math.max(anchorColumn, cursorColumn) + 1;
    const plan = blockInsertPlan(doc, base, column);
    return {
      state: openInsertState(
        { ...state, mode: "normal" },
        text,
        plan.at,
        { lines: plan.lines, column },
        visualCtx,
      ),
      text: null,
      cursor: plan.at,
      history: null,
    };
  }

  const blockwise = base.mode === "visual-block";
  const leave = (
    nextText: string | null,
    target: number,
    register = base.register,
  ): ExecResult => ({
    state: { ...state, mode: "normal", register },
    text: nextText,
    cursor: clampNormalCursor(nextText === null ? doc : docAt(nextText, target, []), target),
    history: null,
  });
  const lines = visualLineRange(doc, base);

  if (name === "~" || name === "u" || name === "U" || name === "r") {
    const map =
      name === "~"
        ? toggleCase
        : name === "u"
          ? (part: string) => part.toLowerCase()
          : name === "U"
            ? (part: string) => part.toUpperCase()
            : (part: string) =>
                part.replace(/\P{M}\p{M}*/gu, (char) => (char === "\n" ? char : action.char!));
    const spans = blockwise
      ? blockRows(doc, base)
      : [base.mode === "visual-line" ? lines : visualCharRange(doc, base)];
    let nextText = text;
    for (const span of [...spans].reverse()) {
      const mapped = mapOutsideTokens(doc, span.start, span.end, map);
      nextText = replaceRange(nextText, span.start, span.end, mapped);
    }
    return leave(nextText === text ? null : nextText, spans[0]?.start ?? cursor);
  }

  if (name === ">" || name === "<") {
    const nextText = indentLines(text, lines, name, Math.min(action.count ?? 1, MAX_COUNT));
    return leave(nextText === text ? null : nextText, firstNonBlankAt(nextText, lines.start));
  }

  if (name === "J") {
    const lineCount = text.slice(lines.start, lines.end).split("\n").length;
    const joined = joinLines(docAt(text, lines.start, doc.tokens), Math.max(2, lineCount), false);
    return joined ? leave(joined.text, joined.cursor) : leave(null, cursor);
  }

  if (name === "p" || name === "P") {
    const { register } = base;
    // Putting over a rectangle has no single place to put, so it does nothing.
    if (register.text.length === 0 || blockwise) return unchanged(base, doc);
    const linewiseSelection = base.mode === "visual-line";
    const range = linewiseSelection ? lines : visualCharRange(doc, base);
    const body = register.kind === "line" ? register.text.slice(0, -1) : register.text;
    const inserted = register.kind === "line" && !linewiseSelection ? `\n${body}\n` : body;
    const nextText = replaceRange(text, range.start, range.end, inserted);
    const replaced = registerFor(text, range, linewiseSelection ? "line" : "char");
    const target = linewiseSelection
      ? firstNonBlankAt(nextText, range.start)
      : inserted.includes("\n")
        ? range.start + (register.kind === "line" ? 1 : 0)
        : range.start + inserted.length - 1;
    // `P` keeps the register, so the same text can replace several selections.
    return leave(nextText, target, name === "p" ? replaced : register);
  }

  const forcedLinewise =
    name === "D" || name === "X" || name === "Y" || name === "C" || name === "S";

  if (blockwise && !forcedLinewise) {
    const rows = blockRows(doc, base);
    const normal: VimState = { ...state, mode: "normal" };
    if (rows.length === 0) {
      return { state: normal, text: null, cursor: clampNormalCursor(doc, cursor), history: null };
    }
    const register: VimRegister = {
      text: rows.map((row) => text.slice(row.start, row.end)).join("\n"),
      kind: "block",
    };
    const first = rows[0]!;
    if (name === "y") {
      return {
        state: { ...normal, register },
        text: null,
        cursor: clampNormalCursor(doc, first.start),
        history: null,
      };
    }
    let nextText = text;
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const row = rows[index]!;
      nextText = replaceRange(nextText, row.start, row.end, "");
    }
    const column = columnOf(text, first.start);
    if (name === "c" || name === "s") {
      const plan = blockInsertPlan(docAt(nextText, first.start, []), base, column);
      return {
        state: openInsertState(
          { ...normal, register },
          nextText,
          first.start,
          { lines: plan.lines, column },
          visualCtx,
        ),
        text: nextText,
        cursor: first.start,
        history: null,
      };
    }
    return {
      state: { ...normal, register },
      text: nextText,
      cursor: clampNormalCursor(docAt(nextText, first.start, []), first.start),
      history: null,
    };
  }

  const linewise = base.mode === "visual-line" || forcedLinewise;
  const range = linewise ? lines : visualCharRange(doc, base);

  const operator: "d" | "c" | "y" =
    name === "y" || name === "Y"
      ? "y"
      : name === "c" || name === "s" || name === "C" || name === "S"
        ? "c"
        : "d";
  const result = applyOperator({ ...state, mode: "normal" }, doc, operator, range, visualCtx);
  if (operator !== "y") return result;
  return { ...result, cursor: clampNormalCursor(doc, Math.min(base.anchor, cursor)) };
}

function execute(state: VimState, doc: VimDoc, action: Action, ctx: ExecContext): ExecResult {
  const base: VimState = { ...state, pending: [] };
  if (action.type === "motion") return executeMotion(base, doc, action.motion);
  if (action.type === "select") {
    const range = evalTextObject(doc, action.object);
    if (!range || range.end <= range.start) return unchanged(base, doc);
    return {
      state: {
        ...base,
        mode: base.mode === "visual-line" ? "visual" : base.mode,
        anchor: snapBackward(doc, range.start),
        desiredColumn: null,
      },
      text: null,
      cursor: vimLastUnitStart(doc, range.start, range.end),
      history: null,
    };
  }
  if (action.type === "operator") {
    return executeOperator(base, doc, action.operator, action.target, ctx);
  }
  return isVimVisualMode(base.mode)
    ? executeVisualSimple(base, doc, action)
    : executeNormalSimple(base, doc, action, ctx);
}

/**
 * Leave insert mode. The text typed since the session opened is recovered by
 * diffing against the snapshot taken on entry, which is what makes `.` able
 * to replay `cw…<Esc>`; an edit that moved the caret out of that contiguous
 * run simply leaves the change unrepeatable rather than guessing.
 */
function finalizeInsert(state: VimState, doc: VimDoc): ExecResult {
  const session = state.insertSession;
  let text = doc.text;
  let inserted: string | null = null;
  if (session) {
    const before = session.text.slice(0, session.cursor);
    const after = session.text.slice(session.cursor);
    if (text.length >= session.text.length && text.startsWith(before) && text.endsWith(after)) {
      inserted = text.slice(session.cursor, text.length - after.length);
    }
  }

  let changed = false;
  if (session?.block && inserted !== null && inserted.length > 0 && !inserted.includes("\n")) {
    const starts = lineStartOffsets(text);
    for (let index = session.block.lines.length - 1; index >= 0; index -= 1) {
      const line = session.block.lines[index]!;
      const lineStartOffset = starts[line];
      if (lineStartOffset === undefined) continue;
      const at = Math.min(lineStartOffset + session.block.column, lineEndAt(text, lineStartOffset));
      if (snapBackward(doc, at) !== at) continue;
      text = replaceRange(text, at, at, inserted);
      changed = true;
    }
  }

  let caret = doc.cursor;
  if (session && !session.block && inserted !== null && session.repeat.count > 1) {
    const repeated = repeatInsert(inserted, session.repeat);
    text = replaceRange(text, session.cursor, session.cursor + inserted.length, repeated);
    changed = text !== doc.text;
    caret = session.cursor + repeated.length;
  }

  // Escape steps back onto a character, but never off the start of the line.
  const target = Math.max(lineStartAt(text, caret), caret - 1);
  const nextDoc = docAt(text, target, changed ? [] : doc.tokens);
  return {
    state: {
      ...state,
      mode: "normal",
      pending: [],
      insertSession: null,
      desiredColumn: null,
      lastChange: session?.body
        ? { body: session.body, count: session.count, insert: inserted }
        : state.lastChange,
    },
    text: changed ? text : null,
    cursor: clampNormalCursor(nextDoc, target),
    history: null,
  };
}

/** Keys that stand in for a motion, but are never the character `r` or `f` waits for. */
const NAMED_KEYS: Record<string, string> = {
  ArrowLeft: "h",
  Backspace: "h",
  ArrowRight: "l",
  ArrowUp: "k",
  ArrowDown: "j",
  Delete: "x",
};

const CHARACTER_PREFIXES = new Set(["r", "f", "F", "t", "T"]);

function keyToken(event: VimKeyEvent): string | null {
  const { key } = event;
  if (event.metaKey || event.altKey) return null;
  if (event.ctrlKey) {
    // Ctrl+Shift+V and Ctrl+Shift+R stay the browser's paste and reload.
    if (event.shiftKey) return null;
    if (key === "v" || key === "V") return CTRL_V_TOKEN;
    if (key === "r" || key === "R") return CTRL_R_TOKEN;
    if (key === "[") return ESC_TOKEN;
    return null;
  }
  if (key === "Escape") return ESC_TOKEN;
  // Tab, Home, End and the page keys stay the app's.
  return NAMED_KEYS[key] ?? (key.length === 1 ? key : null);
}

function passThrough(state: VimState, doc: VimDoc): VimKeyOutcome {
  return { handled: false, state, text: null, cursor: doc.cursor, history: null };
}

export function handleVimKey(state: VimState, doc: VimDoc, event: VimKeyEvent): VimKeyOutcome {
  const token = keyToken(event);
  if (token === null) return passThrough(state, doc);

  if (state.mode === "insert") {
    if (token !== ESC_TOKEN) return passThrough(state, doc);
    return { handled: true, ...finalizeInsert(state, doc) };
  }

  if (token === ESC_TOKEN) {
    if (isVimVisualMode(state.mode)) {
      return {
        handled: true,
        state: { ...state, mode: "normal", pending: [], desiredColumn: null },
        text: null,
        cursor: clampNormalCursor(doc, doc.cursor),
        history: null,
      };
    }
    if (state.pending.length > 0) {
      return {
        handled: true,
        state: { ...state, pending: [] },
        text: null,
        cursor: doc.cursor,
        history: null,
      };
    }
    // Nothing pending in normal mode: Escape belongs to the app again.
    return passThrough(state, doc);
  }

  const pending = [...state.pending, token];
  const awaitsCharacter = CHARACTER_PREFIXES.has(state.pending.at(-1) ?? "");
  const parsed =
    awaitsCharacter && NAMED_KEYS[event.key] ? INVALID : parseCommand(state.mode, pending);
  if (parsed.status === "incomplete") {
    return {
      handled: true,
      state: { ...state, pending },
      text: null,
      cursor: doc.cursor,
      history: null,
    };
  }
  if (parsed.status === "invalid") {
    return {
      handled: true,
      state: { ...state, pending: [] },
      text: null,
      cursor: doc.cursor,
      history: null,
    };
  }
  return {
    handled: true,
    ...execute(state, doc, parsed.action, {
      body: parsed.body,
      count: parsed.count,
      record: true,
    }),
  };
}
