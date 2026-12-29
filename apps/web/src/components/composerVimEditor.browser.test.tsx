import { createRef, useState } from "react";
import type { Editor } from "@tiptap/core";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { createVimState, type VimState } from "~/composerVim";
import { render } from "../../test/render";
import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
} from "./ComposerPromptEditorTiptap";

function VimComposer({ initial }: { initial: string }) {
  const [prompt, setPrompt] = useState({ value: initial, cursor: 0 });
  const [vimState, setVimState] = useState<VimState>(createVimState);
  const [editorRef] = useState(() => createRef<ComposerPromptEditorHandle>());
  return (
    <>
      <ComposerPromptEditorTiptap
        editorRef={editorRef}
        value={prompt.value}
        cursor={prompt.cursor}
        vimState={vimState}
        onVimStateChange={setVimState}
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder=""
        onChange={(value, cursor) => setPrompt({ value, cursor })}
        onPaste={() => {}}
      />
      <output>{prompt.value}</output>
    </>
  );
}

async function mount(initial: string) {
  const screen = await render(<VimComposer initial={initial} />);
  const element = screen.container.querySelector<HTMLElement & { editor: Editor }>(".tiptap")!;
  element.editor.view.focus();
  return Object.assign(screen, {
    element,
    value: () => screen.container.querySelector("output")!.textContent,
    highlighted: (className: string) =>
      [...element.querySelectorAll<HTMLElement>("span")]
        .filter((span) => span.className.includes(className))
        .map((span) => span.textContent)
        .join("|"),
  });
}

const VISUAL = "bg-primary/35";
const CARET = "outline-primary";

it.each([
  ["deletes a word", "alpha beta", "{Escape}dw", "beta"],
  ["selects exactly the characters a visual motion covers", "abcdef", "{Escape}vlld", "def"],
  ["selects backwards", "abcdef", "{Escape}$vhhd", "abc"],
  ["swaps lines with dd and p", "one\ntwo\nthree", "{Escape}ddp", "two\none\nthree"],
  ["undoes a command as one step", "one\ntwo", "{Escape}ddu", "one\ntwo"],
  ["redoes", "alpha beta", "{Escape}dwu{Control>}r{/Control}", "beta"],
  ["repeats a change", "a b c", "{Escape}cwX{Escape}w.", "X X c"],
  ["opens a line and types", "one\ntwo", "{Escape}onew{Escape}", "one\nnew\ntwo"],
  ["swallows keys without a meaning", "abc", "{Escape}QZ", "abc"],
  [
    "edits only the visual block columns",
    "abcd\nefgh\nijkl",
    "{Escape}l{Control>}v{/Control}jjld",
    "ad\neh\nil",
  ],
  [
    "inserts on every visual block line",
    "ab\ncd",
    "{Escape}{Control>}v{/Control}jI- {Escape}",
    "- ab\n- cd",
  ],
  ["deletes a file mention whole", "see [app.ts](src/app.ts) now", "{Escape}wdw", "see now"],
  ["keeps Markdown source literal", "**bold** x", "{Escape}xx", "bold** x"],
])("%s", async (_name, initial, keys, expected) => {
  await using screen = await mount(initial);
  await userEvent.keyboard(keys);
  await expect.poll(screen.value).toBe(expected);
});

it("draws the caret and the exact visual ranges", async () => {
  await using screen = await mount("abcd\n\nefgh");
  expect(screen.highlighted(CARET)).toBe("");
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => screen.highlighted(CARET)).toBe("a");
  await userEvent.keyboard("vl");
  await expect.poll(() => screen.highlighted(VISUAL)).toBe("a|b");
  expect(window.getSelection()?.toString()).toBe("ab");
  await userEvent.keyboard("{Escape}gg0l{Control>}v{/Control}jjl");
  await expect.poll(() => screen.highlighted(VISUAL)).toContain("bc");
  expect(screen.highlighted(VISUAL).replaceAll("|", "")).toBe("bcfg");
  await userEvent.keyboard("{Escape}ggj");
  await expect.poll(() => screen.element.querySelectorAll(".w-\\[1ch\\]").length).toBe(1);
});
