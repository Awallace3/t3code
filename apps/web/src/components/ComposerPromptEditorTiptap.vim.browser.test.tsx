import type { ComposerVimStatus } from "@t3tools/client-runtime/composer-editor/vim-extension";
import { serializeEditorDoc } from "@t3tools/client-runtime/composer-editor/rich-text-doc";
import type { Editor } from "@tiptap/core";
import { createRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../test/render";
import {
  ComposerPromptEditorTiptap as ComposerPromptEditor,
  type ComposerPromptEditorHandle,
  type ComposerPromptEditorProps,
} from "./ComposerPromptEditorTiptap";

const editorRef = createRef<ComposerPromptEditorHandle>();

function Composer(
  props: Required<Pick<ComposerPromptEditorProps, "onCommandKeyDown" | "onVimStatusChange">> & {
    draftKey: string;
    value: string;
    onSuppressed: (suppressed: boolean) => void;
  },
) {
  const [drafts, setDrafts] = useState<Record<string, { value: string; cursor: number }>>({});
  const key = props.draftKey;
  const draft = drafts[key] ?? { value: props.value, cursor: props.value.length };
  return (
    <>
      <button
        type="button"
        onClick={() => setDrafts({ ...drafts, [key]: { value: "", cursor: 0 } })}
      >
        Clear
      </button>
      <ComposerPromptEditor
        editorRef={editorRef}
        draftKey={key}
        value={draft.value}
        cursor={draft.cursor}
        richTextEnabled
        vimEnabled
        onVimStatusChange={props.onVimStatusChange}
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder=""
        onChange={(value, cursor, _expanded, suppressed) => {
          props.onSuppressed(suppressed);
          setDrafts((current) => ({ ...current, [key]: { value, cursor } }));
        }}
        onPaste={() => {}}
        onCommandKeyDown={props.onCommandKeyDown}
      />
    </>
  );
}

async function mountVim(value: string, onCommandKeyDown = vi.fn(() => false)) {
  await using stack = new AsyncDisposableStack();
  let status: ComposerVimStatus | undefined;
  let suppressed = false;
  const composer = (draftKey: string, text = value) => (
    <Composer
      draftKey={draftKey}
      value={text}
      onCommandKeyDown={onCommandKeyDown}
      onVimStatusChange={(next) => {
        status = next;
      }}
      onSuppressed={(next) => {
        suppressed = next;
      }}
    />
  );
  const screen = stack.use(await render(composer("a")));
  const dom = screen.container.querySelector<HTMLElement & { editor: Editor }>(".tiptap");
  if (!dom) throw new Error("Composer did not mount");
  const { editor } = dom;
  await act(async () => {
    editor.commands.focus("end");
  });
  await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
  const environment = stack.move();
  return {
    [Symbol.asyncDispose]: () => environment.disposeAsync(),
    screen,
    editor,
    dom,
    text: () => serializeEditorDoc(editor.state.doc).value,
    mode: () => status?.mode,
    pending: () => status?.pending,
    menuSuppressed: () => suppressed,
    painted: (name: string) =>
      [...dom.querySelectorAll(`.composer-vim-${name}`)].map((node) => node.textContent),
    openDraft: (key: string, text: string) => screen.rerender(composer(key, text)),
  };
}

it("undoes a whole change, with the text typed into it, in one step", async () => {
  await using vim = await mountVim("one two\nthree");
  await userEvent.keyboard("{Escape}ggcwfirst");
  // Leaving and re-entering a word would split an ordinary typing group.
  await userEvent.keyboard("{Backspace}T{Escape}");
  expect(vim.text()).toBe("firsT two\nthree");
  await userEvent.keyboard("wx");
  expect(vim.text()).toBe("firsT wo\nthree");
  await userEvent.keyboard("u");
  expect(vim.text()).toBe("firsT two\nthree");
  await userEvent.keyboard("u");
  expect(vim.text()).toBe("one two\nthree");
  await userEvent.keyboard("{Control>}r{/Control}");
  expect(vim.text()).toBe("firsT two\nthree");
  expect(vim.mode()).toBe("normal");
});

it("undoes a block insert on every line in one step", async () => {
  await using vim = await mountVim("ab\nab\nab");
  await userEvent.keyboard("{Escape}gg0{Control>}v{/Control}jj");
  expect(vim.painted("selection")).toEqual(["a", "a", "a"]);
  await userEvent.keyboard("I- {Escape}");
  expect(vim.text()).toBe("- ab\n- ab\n- ab");
  await userEvent.keyboard("u");
  expect(vim.text()).toBe("ab\nab\nab");
});

it("keeps the caret on empty lines and between lines", async () => {
  await using vim = await mountVim("a\n\n\nb");
  await userEvent.keyboard("{Escape}gg");
  expect(vim.painted("caret")).toEqual(["a"]);
  await userEvent.keyboard("j");
  expect(vim.dom.children[1]?.classList.contains("composer-vim-caret-line")).toBe(true);
  await userEvent.keyboard("ji2{Escape}");
  expect(vim.text()).toBe("a\n\n2\nb");
  await userEvent.keyboard("dd");
  expect(vim.text()).toBe("a\n\nb");
});

it("edits Markdown source and mentions exactly as shown", async () => {
  await using vim = await mountVim("**bold** see [app.ts](src/app.ts) now");
  expect(vim.dom.textContent).toContain("**bold**");
  await userEvent.keyboard("{Escape}0x");
  expect(vim.text()).toBe("*bold** see [app.ts](src/app.ts) now");
  await userEvent.keyboard("$bb");
  expect(vim.dom.querySelector(".composer-vim-caret [data-composer-mention-chip]")).not.toBeNull();
  await userEvent.keyboard("dw");
  expect(vim.text()).toBe("*bold** see now");
});

it("follows the mouse: a click moves the caret and a double click selects", async () => {
  await using vim = await mountVim("alpha beta");
  await userEvent.keyboard("{Escape}0");
  await userEvent.dblClick(vim.dom.querySelector("p")!, { position: { x: 8, y: 8 } });
  await vi.waitFor(() => expect(vim.mode()).toBe("visual"));
  expect(vim.painted("selection").join("") + vim.painted("caret").join("")).toContain("alph");
  await userEvent.keyboard("d");
  expect(vim.text()).toBe(" beta");
  expect(vim.mode()).toBe("normal");
});

it("sends with Enter, never types a line break, and returns to typing once cleared", async () => {
  const onCommandKeyDown = vi.fn(() => false);
  await using vim = await mountVim("one\ntwo", onCommandKeyDown);
  await userEvent.keyboard("{Escape}gg{Enter}");
  expect(onCommandKeyDown).toHaveBeenCalledWith("Enter", expect.anything());
  expect(vim.text()).toBe("one\ntwo");
  expect(vim.painted("caret")).toEqual(["t"]);
  await userEvent.keyboard("yy2");
  expect(vim.pending()).toBe("2");
  await act(async () => vim.screen.container.querySelector("button")?.click());
  await vi.waitFor(() => expect(vim.mode()).toBe("insert"));
  await act(async () => {
    vim.editor.commands.focus();
  });
  await userEvent.keyboard("new{Escape}p");
  expect(vim.text()).toBe("new\ntwo");
});

it("keeps menus closed while moving over a trigger", async () => {
  await using vim = await mountVim("ask /rev");
  await userEvent.keyboard("{Escape}");
  expect(vim.menuSuppressed()).toBe(true);
  await userEvent.keyboard("A");
  expect(vim.menuSuppressed()).toBe(false);
});

it("opens another draft ready to type, with the register carried over", async () => {
  await using vim = await mountVim("from here");
  await userEvent.keyboard("{Escape}0yw");
  await vim.openDraft("b", "to");
  await vi.waitFor(() => expect(vim.mode()).toBe("insert"));
  await userEvent.keyboard("{Escape}p");
  expect(vim.text()).toBe("tofrom ");
});
