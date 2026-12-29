import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ClaudeAdapterSupport from "../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import { CONTINUE_PROMPT } from "../orchestration-v2/RestartContinuation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkmuxClaudeQuery from "./WorkmuxClaudeQuery.ts";
import * as WorkmuxPanes from "./WorkmuxPanes.ts";

const SESSION = "11111111-1111-4111-8111-111111111111";
const layerNode = Layer.merge(NodeServices.layer, NodeCrypto.layerSecureRandom);
const threadId = ThreadId.make("thread-1");

/** The session belongs to the pane, so opening a Claude of T3's own is a failure. */
const noOwnClaude = () => Effect.die("T3 opened its own Claude");
const layerNoOwnClaude = Layer.succeed(ClaudeAdapterSupport.ClaudeAgentSdkQueryRunner, {
  allocateSessionId: Effect.succeed(SESSION),
  open: noOwnClaude,
  forkSession: noOwnClaude,
  subagentLaunchToolUseId: () => Effect.succeed(null),
  subagentModel: () => Effect.succeed(null),
  assertComplete: Effect.void,
});

const line = (fields: Record<string, unknown>) =>
  `${JSON.stringify({ sessionId: SESSION, entrypoint: "cli", ...fields })}\n`;
const typed = (uuid: string, text: string) =>
  line({
    type: "user",
    uuid,
    promptSource: "typed",
    origin: { kind: "human" },
    message: { role: "user", content: text },
  });
const typedMidTurn = (uuid: string, text: string) =>
  line({
    type: "attachment",
    uuid,
    attachment: { type: "queued_command", commandMode: "prompt", prompt: text },
  });
const reply = (uuid: string, text: string) =>
  line({
    type: "assistant",
    uuid,
    message: { role: "assistant", content: [{ type: "text", text }] },
  });
const turnEnd = (uuid: string) => line({ type: "system", subtype: "turn_duration", uuid });

const userMessage = (text: string): SDKUserMessage => ({
  type: "user",
  parent_tool_use_id: null,
  message: { role: "user", content: text },
});

/** Opens the query for a session whose pane is live. Its tmux socket is missing, so a send fails. */
const openPane = Effect.fnUntraced(function* (transcript: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-workmux-" });
  const configDir = path.join(root, "claude");
  const write = Effect.fnUntraced(function* (filePath: string, contents: string) {
    yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true });
    yield* fileSystem.writeFileString(filePath, contents);
  });
  yield* write(path.join(configDir, "projects", "demo", `${SESSION}.jsonl`), transcript);
  yield* write(
    path.join(configDir, "sessions", "1.json"),
    JSON.stringify({
      pid: process.pid,
      sessionId: SESSION,
      cwd: root,
      entrypoint: "cli",
      status: "idle",
    }),
  );
  yield* write(
    path.join(root, "state", "workmux", "agents", "pane.json"),
    JSON.stringify({
      pane_key: { backend: "tmux", instance: path.join(root, "no-tmux"), pane_id: "%0" },
      agent_kind: "claude",
      agent_session_id: SESSION,
    }),
  );
  const context = yield* Layer.build(
    WorkmuxClaudeQuery.layer.pipe(
      Layer.provideMerge(WorkmuxPanes.layer),
      Layer.provide(layerNoOwnClaude),
      Layer.provide(ServerSettings.layerTest({ workmuxThreads: true })),
      Layer.provide(ServerConfig.layerTest(root, path.join(root, "t3"))),
    ),
  ).pipe(
    Effect.provideService(HostProcess.Environment, { XDG_STATE_HOME: path.join(root, "state") }),
  );
  const open = ClaudeAdapterSupport.ClaudeAgentSdkQueryRunner.pipe(
    Effect.flatMap((runner) =>
      runner.open({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-1"),
        options: {
          resume: SESSION,
          model: "claude-haiku-5-5",
          permissionMode: "default",
          tools: [],
          env: { CLAUDE_CONFIG_DIR: configDir },
        },
      }),
    ),
    Effect.provide(context),
  );
  const panes = yield* WorkmuxPanes.WorkmuxPanes.pipe(Effect.provide(context));
  const query = yield* open;
  const messages = yield* Queue.unbounded<string>();
  yield* query.messages.pipe(
    Stream.runForEach((message) =>
      Queue.offer(
        messages,
        message.type === "assistant"
          ? message.message.content
              .map((block) => (block.type === "text" ? block.text : ""))
              .join("")
          : message.type,
      ),
    ),
    Effect.forkScoped,
  );
  return { panes, query, messages };
});

const adopt = (transcript: string, uuid: string, prompt: string) => ({
  threadId,
  uuid,
  prompt,
  offset: Buffer.byteLength(
    transcript.slice(0, transcript.lastIndexOf("\n", transcript.indexOf(uuid)) + 1),
  ),
});

it.live("follows a turn typed in the terminal, and keeps it open for a message added to it", () =>
  Effect.gen(function* () {
    const transcript = [
      typed("p1", "Build it"),
      typedMidTurn("s1", "And test it"),
      reply("a1", "Built and tested"),
      turnEnd("e1"),
    ].join("");
    const { panes, query, messages } = yield* openPane(transcript);
    yield* panes.offerAdoption(SESSION, adopt(transcript, "p1", "Build it"));
    yield* query.offer(userMessage("Build it"));
    assert.strictEqual(yield* Queue.take(messages), "system");
    // The reply answers the added message too, so it must not end the run before T3 has both.
    const early = yield* Queue.take(messages).pipe(Effect.timeoutOption("600 millis"));
    assert.strictEqual(early._tag, "None");
    yield* panes.offerAdoption(SESSION, adopt(transcript, "s1", "And test it"));
    yield* query.offer(userMessage("And test it"));
    assert.deepStrictEqual(yield* Queue.takeN(messages, 2), ["Built and tested", "result"]);
  }).pipe(Effect.scoped, Effect.provide(layerNode)),
);

it.live("re-attaches to the interrupted turn after a restart, not to one still waiting", () =>
  Effect.gen(function* () {
    const transcript = [
      typed("p1", "First"),
      reply("a1", "First reply"),
      turnEnd("e1"),
      typed("p2", "Second"),
      reply("a2", "Second reply"),
      turnEnd("e2"),
    ].join("");
    const { panes, query, messages } = yield* openPane(transcript);
    yield* panes.offerAdoption(SESSION, adopt(transcript, "p2", "Second"));
    yield* panes.setCursor(SESSION, { offset: Buffer.byteLength(transcript), inTurn: false });
    yield* query.offer(userMessage(CONTINUE_PROMPT));
    assert.deepStrictEqual(yield* Queue.takeN(messages, 3), ["system", "First reply", "result"]);
    yield* query.offer(userMessage("Second"));
    assert.deepStrictEqual(yield* Queue.takeN(messages, 3), ["system", "Second reply", "result"]);
  }).pipe(Effect.scoped, Effect.provide(layerNode)),
);
