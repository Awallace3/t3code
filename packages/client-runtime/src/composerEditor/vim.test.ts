import { describe, expect, it } from "vite-plus/test";

import {
  INITIAL_VIM_STATE,
  handleVimKey,
  isVimVisualMode,
  vimBlockSpans,
  vimCaretSpan,
  vimModeLabel,
  vimPendingLabel,
  vimVisualSpan,
  type VimKeyEvent,
  type VimMode,
  type VimState,
  type VimTokenSpan,
} from "./vim.ts";

function tokenize(keys: string): string[] {
  const tokens: string[] = [];
  for (let index = 0; index < keys.length;) {
    if (keys[index] === "<") {
      const end = keys.indexOf(">", index);
      if (end !== -1) {
        tokens.push(keys.slice(index, end + 1));
        index = end + 1;
        continue;
      }
    }
    tokens.push(keys[index]!);
    index += 1;
  }
  return tokens;
}

function keyEvent(token: string): VimKeyEvent {
  const base = { ctrlKey: false, metaKey: false, altKey: false, shiftKey: false };
  switch (token) {
    case "<Esc>":
      return { ...base, key: "Escape" };
    case "<C-v>":
      return { ...base, key: "v", ctrlKey: true };
    case "<C-r>":
      return { ...base, key: "r", ctrlKey: true };
    case "<CR>":
      return { ...base, key: "Enter" };
    case "<Tab>":
      return { ...base, key: "Tab" };
    case "<BS>":
      return { ...base, key: "Backspace" };
    case "<Up>":
      return { ...base, key: "ArrowUp" };
    case "<Down>":
      return { ...base, key: "ArrowDown" };
    default:
      return { ...base, key: token };
  }
}

/**
 * Test driver standing in for the editor extension: it owns the text and the
 * caret, applies whatever the engine returns, and types on the engine's
 * behalf while in insert mode (where the real editor handles input itself).
 * `|` marks the caret in fixtures.
 */
class Editor {
  state: VimState;
  text: string;
  cursor: number;
  tokens: readonly VimTokenSpan[];
  handled = false;
  history: { direction: "undo" | "redo"; count: number } | null = null;

  constructor(marked: string, options: { mode?: VimMode; tokens?: readonly VimTokenSpan[] } = {}) {
    const caret = marked.indexOf("|");
    this.cursor = caret === -1 ? 0 : caret;
    this.text = caret === -1 ? marked : marked.replace("|", "");
    this.tokens = options.tokens ?? [];
    this.state = { ...INITIAL_VIM_STATE, mode: options.mode ?? "normal" };
  }

  press(keys: string): this {
    for (const token of tokenize(keys)) {
      const outcome = handleVimKey(
        this.state,
        { text: this.text, cursor: this.cursor, tokens: this.tokens },
        keyEvent(token),
      );
      this.state = outcome.state;
      if (outcome.text !== null) this.text = outcome.text;
      this.cursor = outcome.cursor;
      this.handled = outcome.handled;
      this.history = outcome.history;
    }
    return this;
  }

  /** What the browser does for us while insert mode is active. */
  type(chars: string): this {
    this.text = this.text.slice(0, this.cursor) + chars + this.text.slice(this.cursor);
    this.cursor += chars.length;
    return this;
  }

  get marked(): string {
    return `${this.text.slice(0, this.cursor)}|${this.text.slice(this.cursor)}`;
  }

  get mode(): VimMode {
    return this.state.mode;
  }
}

const edit = (marked: string, keys: string, options?: { tokens?: readonly VimTokenSpan[] }) =>
  new Editor(marked, options ?? {}).press(keys).marked;

describe("mode switching", () => {
  it("opens in insert mode so the composer still types", () => {
    expect(INITIAL_VIM_STATE.mode).toBe("insert");
  });

  it("leaves insert mode on Escape and steps the caret back onto a character", () => {
    const editor = new Editor("|", { mode: "insert" }).type("hello").press("<Esc>");
    expect(editor.mode).toBe("normal");
    expect(editor.marked).toBe("hell|o");
  });

  it("treats Ctrl+[ as Escape", () => {
    const editor = new Editor("abc|", { mode: "insert" });
    const outcome = handleVimKey(
      editor.state,
      { text: "abc", cursor: 3, tokens: [] },
      { key: "[", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false },
    );
    expect(outcome.state.mode).toBe("normal");
  });

  it("passes insert-mode keys through untouched", () => {
    const editor = new Editor("|abc", { mode: "insert" }).press("w");
    expect(editor.handled).toBe(false);
    expect(editor.text).toBe("abc");
  });

  it("enters insert mode at the requested place", () => {
    expect(edit("  ab|c", "i")).toBe("  ab|c");
    expect(edit("  ab|c", "a")).toBe("  abc|");
    expect(edit("  ab|c", "I")).toBe("  |abc");
    expect(edit("  ab|c", "A")).toBe("  abc|");
    expect(edit("a|b\nc", "o")).toBe("ab\n|\nc");
    expect(edit("ab\nc|", "O")).toBe("ab\n|\nc");
  });

  it("swallows normal-mode keys that mean nothing rather than typing them", () => {
    const editor = new Editor("ab|c").press("q");
    expect(editor.handled).toBe(true);
    expect(editor.text).toBe("abc");
    expect(vimPendingLabel(editor.state)).toBe("");
  });

  it("leaves Enter and Tab to the app so a prompt can still be sent", () => {
    expect(new Editor("ab|c").press("<CR>").handled).toBe(false);
    expect(new Editor("ab|c").press("<Tab>").handled).toBe(false);
  });

  it("keeps Escape available to the app when nothing is pending", () => {
    expect(new Editor("ab|c").press("<Esc>").handled).toBe(false);
    const pending = new Editor("ab|c").press("2");
    expect(vimPendingLabel(pending.state)).toBe("2");
    pending.press("<Esc>");
    expect(pending.handled).toBe(true);
    expect(vimPendingLabel(pending.state)).toBe("");
  });

  it("labels every mode", () => {
    expect(vimModeLabel("insert")).toBe("INSERT");
    expect(vimModeLabel("normal")).toBe("NORMAL");
    expect(vimModeLabel("visual")).toBe("VISUAL");
    expect(vimModeLabel("visual-line")).toBe("V-LINE");
    expect(vimModeLabel("visual-block")).toBe("V-BLOCK");
    expect(isVimVisualMode("visual-block")).toBe(true);
    expect(isVimVisualMode("insert")).toBe(false);
  });
});

describe("motions", () => {
  it("moves by character without leaving the line", () => {
    expect(edit("ab|cd", "h")).toBe("a|bcd");
    expect(edit("ab|cd", "3h")).toBe("|abcd");
    expect(edit("ab|cd", "l")).toBe("abc|d");
    expect(edit("ab|cd", "9l")).toBe("abc|d");
    expect(edit("ab|c\nd", "l")).toBe("ab|c\nd");
  });

  it("moves by word and WORD", () => {
    expect(edit("|foo bar baz", "w")).toBe("foo |bar baz");
    expect(edit("|foo bar baz", "2w")).toBe("foo bar |baz");
    expect(edit("|foo-bar baz", "w")).toBe("foo|-bar baz");
    expect(edit("|foo-bar baz", "W")).toBe("foo-bar |baz");
    expect(edit("foo bar |baz", "b")).toBe("foo |bar baz");
    expect(edit("|foo bar", "e")).toBe("fo|o bar");
    expect(edit("|foo-bar", "E")).toBe("foo-ba|r");
  });

  it("moves to line edges", () => {
    expect(edit("  ab|c", "0")).toBe("|  abc");
    expect(edit("  ab|c", "^")).toBe("  |abc");
    expect(edit("a|bc", "$")).toBe("ab|c");
    expect(edit("a|bc\nde", "$")).toBe("ab|c\nde");
  });

  it("moves between lines and keeps the column", () => {
    expect(edit("abcd|e\nfghij", "j")).toBe("abcde\nfghi|j");
    expect(edit("abcd|e\nx\nfghij", "jj")).toBe("abcde\nx\nfghi|j");
    expect(edit("abc\nde|f", "k")).toBe("de|c\nabc".slice(0, 0) + "ab|c\ndef");
  });

  it("jumps to a line with gg and G", () => {
    expect(edit("a\nb\n|c", "gg")).toBe("|a\nb\nc");
    expect(edit("|a\nb\nc", "G")).toBe("a\nb\n|c");
    expect(edit("|a\nb\nc", "2G")).toBe("a\n|b\nc");
    expect(edit("|a\n  b\nc", "2gg")).toBe("a\n  |b\nc");
  });

  it("finds characters on the line and repeats the search", () => {
    expect(edit("|a.b.c", "f.")).toBe("a|.b.c");
    expect(edit("|a.b.c", "2f.")).toBe("a.b|.c");
    expect(edit("|a.b.c", "t.")).toBe("|a.b.c");
    expect(edit("|a.b.c", "f.;")).toBe("a.b|.c");
    expect(edit("a.b.|c", "F.")).toBe("a.b|.c");
    expect(edit("|a.b.c", "f.f.,")).toBe("a|.b.c");
    expect(edit("|abc", "fz")).toBe("|abc");
  });

  it("jumps between matching brackets", () => {
    expect(edit("|f(a, b)", "%")).toBe("f(a, b|)");
    expect(edit("f(a, b|)", "%")).toBe("f|(a, b)");
    expect(edit("|f(a, (b))", "%")).toBe("f(a, (b)|)");
    expect(edit("|abc", "%")).toBe("|abc");
  });

  it("moves between paragraphs", () => {
    expect(edit("|a\nb\n\nc", "}")).toBe("a\nb\n|\nc");
    expect(edit("a\nb\n\n|c", "{")).toBe("a\nb\n|\nc");
    expect(edit("|a\nb", "}")).toBe("a\n|b");
  });

  it("maps the arrow and Backspace keys onto motions", () => {
    expect(edit("ab|c", "<BS>")).toBe("a|bc");
    expect(edit("abc\nd|ef", "<Up>")).toBe("a|bc\ndef");
    expect(edit("ab|c\ndef", "<Down>")).toBe("abc\nde|f");
  });
});

describe("operators", () => {
  it("deletes by motion", () => {
    expect(edit("|foo bar", "dw")).toBe("|bar");
    expect(edit("|foo bar baz", "d2w")).toBe("|baz");
    expect(edit("|foo bar baz", "2dw")).toBe("|baz");
    // Vim lands the caret on the last remaining character, the space.
    expect(edit("foo |bar", "dw")).toBe("foo| ");
    expect(edit("fo|o bar", "d$")).toBe("f|o");
    expect(edit("foo b|ar", "d0")).toBe("|ar");
    expect(edit("|a.b.c", "df.")).toBe("|b.c");
    expect(edit("|a.b.c", "dt.")).toBe("|.b.c");
    expect(edit("|f(a)b", "d%")).toBe("|b");
  });

  it("deletes whole lines", () => {
    expect(edit("a\nb|b\nc", "dd")).toBe("a\n|c");
    expect(edit("a\n|b\nc\nd", "2dd")).toBe("a\n|d");
    expect(edit("a\nb\n|c", "dd")).toBe("a\n|b");
    expect(edit("on|ly", "dd")).toBe("|");
    expect(edit("a\n  |b\nc", "dj")).toBe("|a");
  });

  it("yanks without changing the text and puts it back", () => {
    const editor = new Editor("|foo bar").press("yw");
    expect(editor.text).toBe("foo bar");
    expect(editor.press("$p").marked).toBe("foo barfoo| ");
    expect(edit("|foo\nbar", "yyp")).toBe("foo\n|foo\nbar");
    expect(edit("|foo\nbar", "yyP")).toBe("|foo\nfoo\nbar");
    expect(edit("|ab", "ylp")).toBe("a|ab");
    expect(edit("a|b", "ylP")).toBe("a|bb");
    expect(edit("|ab", "yl3p")).toBe("aaa|ab");
  });

  it("changes by motion and enters insert mode", () => {
    const editor = new Editor("|foo bar").press("cw");
    expect(editor.mode).toBe("insert");
    expect(editor.marked).toBe("| bar");
    expect(editor.type("baz").press("<Esc>").marked).toBe("ba|z bar");
    expect(new Editor("|foo\nbar").press("cc").marked).toBe("|\nbar");
    expect(new Editor("fo|o bar").press("C").marked).toBe("fo|");
  });

  it("cancels an operator whose motion goes nowhere", () => {
    const editor = new Editor("|abc").press("dz");
    expect(editor.text).toBe("abc");
    expect(editor.mode).toBe("normal");
    expect(vimPendingLabel(editor.state)).toBe("");
  });
});

describe("text objects", () => {
  it("selects words", () => {
    expect(edit("foo b|ar baz", "diw")).toBe("foo | baz");
    expect(edit("foo b|ar baz", "daw")).toBe("foo |baz");
    expect(edit("foo-b|ar baz", "diw")).toBe("foo-| baz");
    expect(edit("foo-b|ar baz", "diW")).toBe("| baz");
    expect(edit("a b|b cc dd", "d2iw")).toBe("a |cc dd");
  });

  it("selects quoted text", () => {
    expect(edit('say "he|llo" now', 'di"')).toBe('say "|" now');
    expect(edit('say "he|llo" now', 'da"')).toBe("say | now");
    expect(edit("say '|x' now", "di'")).toBe("say '|' now");
    expect(edit('|say "hello"', 'di"')).toBe('say "|"');
  });

  it("selects bracketed text", () => {
    expect(edit("f(a, |b)", "di(")).toBe("f(|)");
    expect(edit("f(a, |b)", "da(")).toBe("|f");
    expect(edit("f(a, |b)", "dib")).toBe("f(|)");
    expect(edit("x[1, |2]", "di]")).toBe("x[|]");
    expect(edit("{ a|: 1 }", "diB")).toBe("{|}");
    expect(edit("f(a, (b|c))", "di(")).toBe("f(a, (|))");
    expect(edit("no brackets |here", "di(")).toBe("no brackets |here");
  });

  it("cancels a counted delimiter object instead of guessing", () => {
    expect(edit("f(a, |b)", "d2i(")).toBe("f(a, |b)");
  });

  it("changes inside a text object", () => {
    const editor = new Editor("f(a, |b)").press("ci(");
    expect(editor.mode).toBe("insert");
    expect(editor.type("z").press("<Esc>").marked).toBe("f(|z)");
  });
});

describe("single-key edits", () => {
  it("deletes characters", () => {
    expect(edit("a|bc", "x")).toBe("a|c");
    expect(edit("a|bcd", "2x")).toBe("a|d");
    expect(edit("a|b", "x")).toBe("|a");
    expect(edit("ab|c", "X")).toBe("a|c");
    expect(edit("|abc", "X")).toBe("|abc");
    expect(edit("ab|cd", "D")).toBe("a|b");
  });

  it("substitutes and replaces", () => {
    expect(new Editor("a|bc").press("s").type("XY").press("<Esc>").marked).toBe("aX|Yc");
    expect(new Editor("ab\nc|d").press("S").type("z").press("<Esc>").marked).toBe("ab\n|z");
    expect(edit("a|bc", "rz")).toBe("a|zc");
    expect(edit("a|bcd", "2rz")).toBe("az|zd");
    expect(edit("a|b", "3rz")).toBe("a|b");
  });

  it("toggles case", () => {
    expect(edit("|abc", "~")).toBe("A|bc");
    expect(edit("|abc", "3~")).toBe("AB|C");
  });

  it("joins lines", () => {
    expect(edit("|foo\n  bar", "J")).toBe("foo| bar");
    expect(edit("|foo\n  bar", "gJ")).toBe("foo|  bar");
    expect(edit("|a\nb\nc", "3J")).toBe("a b| c");
    expect(edit("|only", "J")).toBe("|only");
    expect(edit("|foo\n)bar", "J")).toBe("foo|)bar");
  });

  it("asks the editor for undo and redo instead of keeping its own stack", () => {
    const undo = new Editor("a|bc").press("u");
    expect(undo.history).toEqual({ direction: "undo", count: 1 });
    expect(undo.text).toBe("abc");
    expect(new Editor("a|bc").press("3u").history).toEqual({ direction: "undo", count: 3 });
    expect(new Editor("a|bc").press("<C-r>").history).toEqual({ direction: "redo", count: 1 });
  });
});

describe("visual mode", () => {
  it("selects characters and reports the span", () => {
    const editor = new Editor("|foo bar").press("v2l");
    expect(editor.mode).toBe("visual");
    expect(
      vimVisualSpan(editor.state, { text: editor.text, cursor: editor.cursor, tokens: [] }),
    ).toEqual({ start: 0, end: 3 });
  });

  it("deletes, yanks and changes a selection", () => {
    expect(edit("|foo bar", "vlld")).toBe("| bar");
    expect(edit("|foo bar", "vllx")).toBe("| bar");
    const yanked = new Editor("|foo bar").press("vlly");
    expect(yanked.mode).toBe("normal");
    expect(yanked.text).toBe("foo bar");
    expect(yanked.press("$p").marked).toBe("foo barfo|o");
    const changed = new Editor("|foo bar").press("vllc");
    expect(changed.mode).toBe("insert");
    expect(changed.type("X").press("<Esc>").marked).toBe("|X bar");
  });

  it("selects whole lines with V", () => {
    const editor = new Editor("a\nb|b\nc").press("V");
    expect(editor.mode).toBe("visual-line");
    expect(
      vimVisualSpan(editor.state, { text: editor.text, cursor: editor.cursor, tokens: [] }),
    ).toEqual({ start: 2, end: 4 });
    expect(editor.press("d").marked).toBe("a\n|c");
    expect(edit("a\n|b\nc", "Vjd")).toBe("|a");
  });

  it("forces linewise edits from a characterwise selection", () => {
    expect(edit("a\nb|b\nc", "vD")).toBe("a\n|c");
    expect(edit("a\nb|b\nc", "vlY")).toBe("a\nb|b\nc");
  });

  it("swaps the moving end with o", () => {
    const editor = new Editor("|abcdef").press("v3lo");
    expect(editor.marked).toBe("|abcdef");
    expect(editor.state.anchor).toBe(3);
    expect(editor.press("d").text).toBe("ef");
  });

  it("switches and leaves visual modes", () => {
    expect(new Editor("a|bc").press("vV").mode).toBe("visual-line");
    expect(new Editor("a|bc").press("vv").mode).toBe("normal");
    expect(new Editor("a|bc").press("v<Esc>").mode).toBe("normal");
    expect(new Editor("a|bc").press("<C-v>").mode).toBe("visual-block");
  });

  it("ignores keys with no visual meaning", () => {
    const editor = new Editor("a|bc").press("vp");
    expect(editor.mode).toBe("visual");
    expect(editor.text).toBe("abc");
  });
});

describe("visual block", () => {
  it("deletes a column across lines", () => {
    expect(edit("|abc\nabc\nabc", "<C-v>jjld")).toBe("|c\nc\nc");
  });

  it("yanks a block and puts it back column-wise", () => {
    const editor = new Editor("|ab\nab").press("<C-v>jy");
    expect(editor.state.register).toEqual({ text: "a\na", kind: "block" });
    expect(editor.press("$p").marked).toBe("ab|a\naba");
  });

  it("inserts the same text on every selected line", () => {
    const editor = new Editor("|ab\nab\nab").press("<C-v>jjI");
    expect(editor.mode).toBe("insert");
    expect(editor.type("- ").press("<Esc>").text).toBe("- ab\n- ab\n- ab");
  });

  it("appends after the block on every selected line", () => {
    const editor = new Editor("|ab\nab").press("<C-v>jlA");
    expect(editor.type("!").press("<Esc>").text).toBe("ab!\nab!");
  });

  it("skips lines that are too short to reach the column", () => {
    const editor = new Editor("abc|d\nx\nabcd").press("<C-v>jjI");
    expect(editor.type("-").press("<Esc>").text).toBe("abc-d\nx\nabc-d");
  });
});

describe("dot repeat", () => {
  it("repeats a single-key edit", () => {
    expect(edit("|abcdef", "x..")).toBe("|def");
  });

  it("repeats an operator with its count", () => {
    expect(edit("|a b c d", "dw.")).toBe("|c d");
    expect(edit("|a b c d e", "2dw.")).toBe("|e");
    expect(edit("|a b c d e", "dw3.")).toBe("|e");
  });

  it("repeats an insert session", () => {
    const editor = new Editor("|foo bar").press("cw").type("X").press("<Esc>");
    expect(editor.marked).toBe("|X bar");
    expect(editor.press("w.").marked).toBe("X |X");
  });

  it("keeps the last change across motions and yanks", () => {
    expect(edit("|abcdef", "xyl.")).toBe("|cdef");
  });

  it("does nothing when there is no change to repeat", () => {
    const editor = new Editor("a|bc").press(".");
    expect(editor.text).toBe("abc");
  });

  it("forgets the change after a visual edit", () => {
    const editor = new Editor("|abcdef").press("x").press("vld").press(".");
    expect(editor.text).toBe("def");
  });
});

describe("inline tokens stay atomic", () => {
  // "see @src/app.ts now" — the mention occupies [4, 15).
  const tokens: readonly VimTokenSpan[] = [{ start: 4, end: 15 }];
  const prompt = "see @src/app.ts now";

  it("deletes a whole mention rather than part of one", () => {
    const editor = new Editor(`see |@src/app.ts now`, { tokens }).press("dw");
    expect(editor.text).toBe("see now");
  });

  it("never leaves the caret inside a mention", () => {
    expect(new Editor(`|see @src/app.ts now`, { tokens }).press("4l").cursor).toBe(4);
    expect(new Editor(`|see @src/app.ts now`, { tokens }).press("5l").cursor).toBe(15);
  });

  it("widens a characterwise delete over a mention it only clips", () => {
    const editor = new Editor(`see @src/ap|p.ts now`, { tokens: [{ start: 4, end: 15 }] });
    editor.cursor = 10;
    editor.press("x");
    expect(editor.text).toBe("see  now");
  });

  it("refuses to case-fold or overwrite a mention", () => {
    const caseFold = new Editor(`see |@src/app.ts now`, { tokens }).press("~");
    expect(caseFold.text).toBe(prompt);
    const replace = new Editor(`see |@src/app.ts now`, { tokens }).press("rz");
    expect(replace.text).toBe(prompt);
  });
});

describe("caret and selection spans", () => {
  it("reports a one-character block caret in normal mode", () => {
    expect(
      vimCaretSpan(
        { ...INITIAL_VIM_STATE, mode: "normal" },
        { text: "abc", cursor: 1, tokens: [] },
      ),
    ).toEqual({
      start: 1,
      end: 2,
    });
  });

  it("reports no block caret past the last character of a line", () => {
    expect(
      vimCaretSpan({ ...INITIAL_VIM_STATE, mode: "normal" }, { text: "", cursor: 0, tokens: [] }),
    ).toBeNull();
    expect(
      vimCaretSpan(
        { ...INITIAL_VIM_STATE, mode: "insert" },
        { text: "abc", cursor: 1, tokens: [] },
      ),
    ).toBeNull();
  });

  it("covers a clipped mention in the highlighted span", () => {
    const state: VimState = { ...INITIAL_VIM_STATE, mode: "visual", anchor: 0 };
    expect(
      vimVisualSpan(state, { text: "see @src/app.ts", cursor: 6, tokens: [{ start: 4, end: 15 }] }),
    ).toEqual({
      start: 0,
      end: 15,
    });
  });
});

describe("visual block spans", () => {
  const spansFor = (marked: string, keys: string) => {
    const editor = new Editor(marked).press(keys);
    return vimBlockSpans(editor.state, {
      text: editor.text,
      cursor: editor.cursor,
      tokens: editor.tokens,
    });
  };

  it("reports one span per line, covering only the block columns", () => {
    // "abcd\nabcd\nabcd": columns 1..2 on all three lines.
    expect(spansFor("a|bcd\nabcd\nabcd", "<C-v>jjl")).toEqual([
      { start: 1, end: 3 },
      { start: 6, end: 8 },
      { start: 11, end: 13 },
    ]);
  });

  it("reports nothing for a mode that is not visual block", () => {
    expect(spansFor("a|bc", "vl")).toBeNull();
    expect(spansFor("a|bc", "Vl")).toBeNull();
    expect(spansFor("a|bc", "l")).toBeNull();
  });

  it("omits lines too short to reach the block, as an edit would", () => {
    expect(spansFor("abc|d\nab\nabcd", "<C-v>jj")).toEqual([
      { start: 3, end: 4 },
      { start: 11, end: 12 },
    ]);
  });

  it("matches the text a block delete removes", () => {
    const spans = spansFor("|abcd\nabcd", "<C-v>jl") ?? [];
    const text = "abcd\nabcd";
    expect(spans.map((span) => text.slice(span.start, span.end))).toEqual(["ab", "ab"]);
    expect(edit("|abcd\nabcd", "<C-v>jld")).toBe("|cd\ncd");
  });

  it("covers a whole inline token a column only clips", () => {
    const editor = new Editor("|x @src/app.ts\ny @src/app.ts", {
      tokens: [
        { start: 2, end: 13 },
        { start: 16, end: 27 },
      ],
    }).press("<C-v>j3l");
    expect(
      vimBlockSpans(editor.state, {
        text: editor.text,
        cursor: editor.cursor,
        tokens: editor.tokens,
      }),
    ).toEqual([
      { start: 0, end: 13 },
      { start: 14, end: 27 },
    ]);
  });
});

describe("edits that must not touch neighbouring text", () => {
  it.each([
    ["f|oo\nbar", "d$", "|f\nbar"],
    ["fo|o bar", "cw", "fo| bar"],
    ["|ab\nab", "<C-v>j~", "|Ab\nAb"],
    ["|\u{1F600}b", "x", "|b"],
    ["|ab", "r<BS>", "|ab"],
    ["a\n|b", "dj", "a\n|b"],
    ["a b|b c", "viwd", "a | c"],
    ["|a\nb", "Vjy", "|a\nb"],
    ["|ab cd", "yiwwviwp", "ab a|b"],
    ["|a\nb", ">>", "  |a\nb"],
  ])("%j with %s gives %j", (before, keys, after) => {
    expect(edit(before, keys)).toBe(after);
  });

  it("keeps the caret on its line when Escape follows an empty insert", () => {
    expect(edit("|a", "o<Esc>")).toBe("a\n|");
  });

  it("appends at every line's own end with $A in a block", () => {
    const editor = new Editor("|ab\nabcd").press("<C-v>j$A").type("!").press("<Esc>");
    expect(editor.text).toBe("ab!\nabcd!");
  });

  it("repeats a counted insert", () => {
    expect(new Editor("|b").press("3i").type("x").press("<Esc>").marked).toBe("xx|xb");
  });

  it("leaves Ctrl+Shift+V to the browser's paste", () => {
    const outcome = handleVimKey(
      { ...INITIAL_VIM_STATE, mode: "normal" },
      { text: "abc", cursor: 0, tokens: [] },
      { key: "V", ctrlKey: true, metaKey: false, altKey: false, shiftKey: true },
    );
    expect(outcome.handled).toBe(false);
  });
});

describe("edges that would strand the caret", () => {
  it("survives an empty prompt", () => {
    const editor = new Editor("|", { mode: "insert" }).press("<Esc>");
    expect(editor.marked).toBe("|");
    expect(editor.press("xdwdd$w%p").text).toBe("");
  });

  it("clamps counts instead of looping forever", () => {
    expect(edit("|abc", "99999l")).toBe("ab|c");
    expect(edit("|abc", "99999dw")).toBe("|");
  });

  it("deletes to the end of the text", () => {
    expect(edit("foo |bar", "dW")).toBe("foo| ");
    expect(edit("|foo", "dw")).toBe("|");
    expect(edit("a\n|b", "dG")).toBe("|a");
  });

  it("changes whole lines from a linewise selection", () => {
    const editor = new Editor("a\n|b\nc").press("VC");
    expect(editor.mode).toBe("insert");
    expect(editor.type("z").press("<Esc>").marked).toBe("a\n|z\nc");
  });

  it("repeats an opened line with the text that was typed into it", () => {
    const editor = new Editor("|a").press("o").type("x").press("<Esc>");
    expect(editor.marked).toBe("a\n|x");
    expect(editor.press(".").text).toBe("a\nx\nx");
  });

  it("puts a line register into a single-line prompt", () => {
    expect(edit("|abc", "yyp")).toBe("abc\n|abc");
    expect(edit("|abc", "yyP")).toBe("|abc\nabc");
    expect(edit("|abc", "yy2p")).toBe("abc\n|abc\nabc");
  });

  it("deletes a block whose rows are ragged", () => {
    expect(edit("|abcd\nab\nabcd", "<C-v>jj2ld")).toBe("|d\n\nd");
  });

  it("leaves the caret on a character after every command", () => {
    for (const keys of ["$", "dd", "D", "x", "yyp", "J", "G", "cc<Esc>"]) {
      const editor = new Editor("|alpha\nbeta\ngamma").press(keys);
      const lineEnd = editor.text.indexOf("\n", editor.cursor);
      const bound = lineEnd === -1 ? editor.text.length : lineEnd;
      const lineStart = editor.text.lastIndexOf("\n", Math.max(0, editor.cursor - 1)) + 1;
      expect(editor.cursor, keys).toBeLessThanOrEqual(Math.max(lineStart, bound - 1));
      expect(editor.cursor, keys).toBeGreaterThanOrEqual(0);
    }
  });
});
