import { neovimTerminal } from "@t3tools/client-runtime/state/terminal";
import { AuthTerminalOperateScope, EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { TerminalOpenInput } from "@t3tools/contracts/terminal";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, useMessages } from "gt-react";
import { createContext, use } from "react";

import { useStableCallback } from "./hooks/useStableCallback";
import { focusTerminal } from "./lib/terminalFocus";
import { randomUUID } from "./lib/utils";
import { readEnvironmentScope } from "./state/session";
import { terminalEnvironment } from "./state/terminal";
import { useAtomCommand } from "./state/use-atom-command";
import { useTerminalUiStateStore } from "./terminalUiStateStore";

export function useThreadNeovim(
  thread: ScopedThreadRef | null,
  workspaceRoot: string | undefined,
  worktreePath: string | null,
) {
  const openTerminal = useStableCallback(useAtomCommand(terminalEnvironment.open, "terminal open"));
  const m = useMessages();
  if (!thread || !workspaceRoot) return null;
  const open = async (target: NonNullable<TerminalOpenInput["neovim"]>) => {
    if (!readEnvironmentScope(thread.environmentId, AuthTerminalOperateScope)) {
      return AsyncResult.failure(
        Cause.fail(
          new EnvironmentAuthorizationError({
            requiredScope: AuthTerminalOperateScope,
            message: m(msg("This connection cannot open an editor on this environment.")),
          }),
        ),
      );
    }
    const request = neovimTerminal({
      ...thread,
      workspaceRoot,
      worktreePath,
      uuid: randomUUID(),
      target,
    });
    const result = await openTerminal(request);
    if (result._tag === "Success") {
      useTerminalUiStateStore
        .getState()
        .ensureTerminal(thread, request.input.terminalId, { open: true });
      focusTerminal(thread, request.input.terminalId);
    }
    return result;
  };
  return { environmentId: thread.environmentId, open };
}

export const NeovimContext = createContext<ReturnType<typeof useThreadNeovim>>(null);

export function useNeovim(environmentId: EnvironmentId | null) {
  const editor = use(NeovimContext);
  return editor?.environmentId === environmentId ? editor.open : null;
}
