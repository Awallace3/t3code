import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import type { AcpAdapterRuntimeInput } from "@t3tools/provider-acp/server/adapter";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

/** Lets an agy outside T3 Code that has a session open serve it, instead of starting `agy acp`. */
export const AntigravitySessionHost = Context.Reference<{
  readonly hasSession: (sessionId: string) => Effect.Effect<boolean>;
  readonly attach: (
    input: Pick<AcpAdapterRuntimeInput, "onTermination"> & { readonly sessionId: string },
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"] | undefined,
    never,
    Scope.Scope
  >;
}>("t3/provider/acp/AntigravitySessionHost", {
  defaultValue: () => ({ hasSession: () => Effect.succeed(false), attach: () => Effect.undefined }),
});
