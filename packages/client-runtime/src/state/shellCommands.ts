import type { EditorId } from "@t3tools/contracts/editor";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Atom from "effect/reactivity/Atom";

import { createEnvironmentRpcCommand } from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";

/** Desktop editors follow the viewing machine. Terminal editors follow the thread. */
export function editorTargets(
  desktop: readonly EditorId[],
  canOpenNeovim: boolean,
): readonly EditorId[] {
  if (desktop.includes("nvim"))
    return canOpenNeovim ? desktop : desktop.filter((id) => id !== "nvim");
  return canOpenNeovim ? [...desktop, "nvim"] : desktop;
}

export function createShellEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    openInEditor: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:shell:open-in-editor",
      tag: WS_METHODS.shellOpenInEditor,
    }),
  };
}
