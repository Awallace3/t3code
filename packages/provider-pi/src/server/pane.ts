// oxlint-disable-next-line effecttsgo/node-builtin-import -- Unbundled Node loads the extension as text in dev and tests.
import * as NodeFS from "node:fs";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import type { PiRpcConnection, PiRpcError } from "./rpc.ts";

export { PiRpcError, piRecordString, type PiRpcConnection, type PiRpcRecord } from "./rpc.ts";
export { piHome, resolvePiAgentDir } from "./usage.ts";

/** Lets the host keep a session in one Pi: two of them write to its file without seeing each other. */
export const PiSessionHost = Context.Reference<{
  /** A Pi outside T3 Code that has the session open, to use instead of starting one. */
  readonly attach: (input: {
    readonly sessionFile: string;
    readonly environment: NodeJS.ProcessEnv;
  }) => Effect.Effect<PiRpcConnection | undefined, PiRpcError, Scope.Scope>;
  /** Sees each Pi T3 Code starts for a thread. */
  readonly started: (input: {
    readonly connection: PiRpcConnection;
    readonly environment: NodeJS.ProcessEnv;
  }) => Effect.Effect<PiRpcConnection, never, Scope.Scope>;
}>("@t3tools/provider-pi/server/PiSessionHost", {
  defaultValue: () => ({
    attach: () => Effect.undefined,
    started: ({ connection }) => Effect.succeed(connection),
  }),
});

declare const __T3CODE_PI_PANE_EXTENSION__: string;

/** Loaded by the user's own Pi in a terminal. Its sockets go in `t3code/` in Pi's config directory. */
export const PI_PANE_EXTENSION_SOURCE =
  typeof __T3CODE_PI_PANE_EXTENSION__ === "string"
    ? __T3CODE_PI_PANE_EXTENSION__
    : NodeFS.readFileSync(new URL("./paneExtension.ts", import.meta.url), "utf8");
export const PI_PANE_PROTOCOL = 1;
