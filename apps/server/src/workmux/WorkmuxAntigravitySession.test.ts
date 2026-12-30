import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";

import * as ServerConfig from "../config.ts";
import { AntigravitySessionHost } from "../provider/acp/AntigravitySessionHost.ts";
import * as ServerSettings from "../serverSettings.ts";
import { antigravityTurnInputs, readAntigravityTranscript } from "./AntigravityTranscript.ts";
import * as WorkmuxAntigravityPanes from "./WorkmuxAntigravityPanes.ts";
import * as WorkmuxAntigravitySession from "./WorkmuxAntigravitySession.ts";
import * as WorkmuxPanes from "./WorkmuxPanes.ts";

const SESSION = "11111111-1111-4111-8111-111111111111";
const threadId = ThreadId.make("thread-1");

const line = (type: string, fields: Record<string, unknown>) =>
  `${JSON.stringify({ type, status: "DONE", created_at: "2026-01-01T00:00:00Z", ...fields })}\n`;
const typed = (text: string) =>
  line("USER_INPUT", {
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlater\n</ADDITIONAL_METADATA>`,
  });
const reply = (step_index: number, fields: Record<string, unknown>) =>
  line("PLANNER_RESPONSE", { step_index, input_tokens: 5, ...fields });

const summary = ({ update }: EffectAcpSchema.SessionNotification): string => {
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
      return update.content.type === "text" ? update.content.text : "";
    case "tool_call":
    case "tool_call_update":
      return `${update.toolCallId} ${update.status}`;
    default:
      return update.sessionUpdate;
  }
};

/** This process holds the conversation's lock, as agy does in a pane. */
const openPane = Effect.fnUntraced(function* (transcript: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-workmux-" });
  const agyHome = path.join(root, ".gemini", "antigravity-cli");
  const lock = path.join(agyHome, "presence", `${SESSION}.lock`);
  yield* fileSystem.makeDirectory(path.dirname(lock), { recursive: true });
  yield* fileSystem.open(lock, { flag: "w" });
  const agents = path.join(root, "state", "workmux", "agents");
  yield* fileSystem.makeDirectory(agents, { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(agents, "pane.json"),
    JSON.stringify({
      pane_key: { backend: "tmux", instance: path.join(root, "no-tmux"), pane_id: "%0" },
      agent_kind: "agy",
      pane_pid: process.pid,
      status: "working",
    }),
  );
  const context = yield* Layer.build(
    WorkmuxAntigravitySession.layer.pipe(
      Layer.provideMerge(WorkmuxAntigravityPanes.layer),
      Layer.provideMerge(WorkmuxPanes.layer),
      Layer.provide(ServerSettings.layerTest({ workmuxThreads: true })),
      Layer.provide(ServerConfig.layerTest(root, path.join(root, "t3"))),
    ),
  ).pipe(
    Effect.provideService(HostProcess.HomeDirectory, root),
    Effect.provideService(HostProcess.Environment, { XDG_STATE_HOME: path.join(root, "state") }),
  );
  const { panes, transcriptPath, host } = yield* Effect.gen(function* () {
    return {
      panes: yield* WorkmuxPanes.WorkmuxPanes,
      transcriptPath: (yield* WorkmuxAntigravityPanes.WorkmuxAntigravityPanes).transcriptPath(
        SESSION,
      ),
      host: yield* AntigravitySessionHost,
    };
  }).pipe(Effect.provide(context));
  yield* fileSystem.makeDirectory(path.dirname(transcriptPath), { recursive: true });
  yield* fileSystem.writeFileString(transcriptPath, transcript);
  const runtime = yield* host.attach({ sessionId: SESSION, onTermination: () => Effect.void });
  assert.isDefined(runtime);
  const updates = yield* Queue.unbounded<string>();
  yield* runtime.handleSessionUpdate((update) => Queue.offer(updates, summary(update)));
  const prompt = (text: string) => runtime.prompt({ prompt: [{ type: "text", text }] });
  return { panes, prompt, updates, transcriptPath };
});

const adopt = (transcript: string, prompt: string) => ({
  threadId,
  uuid: prompt,
  prompt,
  offset: Buffer.byteLength(transcript.slice(0, transcript.indexOf(typed(prompt)))),
});

// Which conversation a pane has open is only known on Linux.
it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "follows a turn typed in the terminal, and keeps it open for a message added to it",
  () =>
    Effect.gen(function* () {
      const transcript = [
        typed("Build it"),
        reply(1, { tool_calls: [{ name: "run_command", args: { CommandLine: "make" } }] }),
        line("GENERIC", { step_index: 2, content: "built" }),
        typed("And test it"),
        reply(4, { content: "Built and tested" }),
        typed("Next"),
        reply(6, { content: "Another turn" }),
      ].join("");
      const { panes, prompt, updates } = yield* openPane(transcript);
      yield* panes.offerAdoption(SESSION, adopt(transcript, "Build it"));
      const run = yield* Effect.forkScoped(prompt("Build it"));
      assert.deepStrictEqual(yield* Queue.takeN(updates, 3), [
        "step-2 in_progress",
        "usage_update",
        "step-2 completed",
      ]);
      // The reply answers the added message too, so it must not end the run before T3 has both.
      const early = yield* Queue.take(updates).pipe(Effect.timeoutOption("600 millis"));
      assert.strictEqual(early._tag, "None");
      yield* panes.offerAdoption(SESSION, adopt(transcript, "And test it"));
      assert.deepStrictEqual(yield* prompt("And test it"), { stopReason: "end_turn" });
      assert.deepStrictEqual(yield* Fiber.join(run), { stopReason: "end_turn" });
      assert.deepStrictEqual(yield* Queue.takeAll(updates), [
        "usage_update",
        "Built and tested",
        "usage_update",
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps a turn open through retries, and starts one when agy wakes itself", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const file = yield* fileSystem.makeTempFileScoped();
    yield* fileSystem.writeFileString(
      file,
      [
        typed("Go"),
        reply(1, {}),
        line("ERROR_MESSAGE", { step_index: 2, error: "timeout" }),
        typed("Still there?"),
        reply(4, { content: "Yes" }),
        line("SYSTEM_MESSAGE", { step_index: 5, content: "Command finished" }),
        reply(6, { content: "It finished" }),
        line("SYSTEM_MESSAGE", { step_index: 7, content: "Unanswered" }),
      ].join(""),
    );
    const { lines } = yield* readAntigravityTranscript(file, 0);
    const { inputs, inTurn, undecidedAt } = antigravityTurnInputs(SESSION, lines);
    assert.deepStrictEqual(
      inputs.map(({ event }) => [event.type, event.text, event.human]),
      [
        ["prompt", "Go", true],
        ["steer", "Still there?", true],
        ["prompt", "Command finished", false],
      ],
    );
    assert.isFalse(inTurn);
    assert.strictEqual(undecidedAt, lines.at(-1)?.start);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
