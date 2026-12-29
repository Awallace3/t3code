import * as NodeNet from "node:net";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { PiSessionHost, type PiRpcRecord } from "@t3tools/provider-pi/server/pane";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";

import * as ServerConfig from "../config.ts";
import { CONTINUE_PROMPT } from "../orchestration-v2/RestartContinuation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { piTurnInputs } from "./PiSession.ts";
import * as WorkmuxPanes from "./WorkmuxPanes.ts";
import * as WorkmuxPiConnection from "./WorkmuxPiConnection.ts";
import * as WorkmuxPiPanes from "./WorkmuxPiPanes.ts";

const layerNode = Layer.merge(NodeServices.layer, NodeCrypto.layerSecureRandom);
const threadId = ThreadId.make("thread-1");

const user = (id: string, content: string) => ({
  type: "message",
  id,
  message: { role: "user", content },
});
const reply = (id: string, text: string, stopReason = "stop") => ({
  type: "message",
  id,
  message: { role: "assistant", content: [{ type: "text", text }], stopReason },
});

/** Answers like T3's extension in a terminal's Pi, for one client. */
const servePi = Effect.fnUntraced(function* (input: {
  readonly socketPath: string;
  readonly sessionFile: string;
  readonly entries: ReadonlyArray<object>;
  readonly isStreaming: boolean;
}) {
  const requests = yield* Queue.unbounded<PiRpcRecord>();
  const state = {
    protocol: 1,
    tmux: { socket: "tmux", pane: "%0" },
    sessionId: "session",
    sessionFile: input.sessionFile,
    cwd: "/demo",
    entryCount: input.entries.length,
    leafId: null,
    isStreaming: input.isStreaming,
  };
  let follower: NodeNet.Socket | undefined;
  const write = (socket: NodeNet.Socket | undefined, record: object) =>
    socket?.write(`${JSON.stringify(record)}\n`);
  const server = NodeNet.createServer((socket) => {
    let buffer = "";
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk) => {
      const lines = (buffer + String(chunk)).split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const request = JSON.parse(line) as PiRpcRecord;
        const from = Number(request.from ?? 0);
        if (request.type === "follow") follower = socket;
        if (request.type === "prompt") Queue.offerUnsafe(requests, request);
        write(socket, {
          type: "response",
          id: request.id,
          success: true,
          data:
            request.type === "follow"
              ? { from, entries: input.entries.slice(from), sent: [], state }
              : state,
        });
      }
    });
  });
  yield* Effect.acquireRelease(
    Effect.callback<void>((resume) => {
      server.listen(input.socketPath, () => resume(Effect.void));
    }),
    () => Effect.sync(() => server.close()),
  );
  return { requests, broadcast: (record: object) => Effect.sync(() => write(follower, record)) };
});

const openPane = Effect.fnUntraced(function* (
  entries: ReadonlyArray<object>,
  { isStreaming = false } = {},
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-pi-" });
  const sessionFile = path.join(root, "session.jsonl");
  yield* fileSystem.makeDirectory(path.join(root, "t3code"));
  const pi = yield* servePi({
    socketPath: path.join(root, "t3code", `${process.pid}.sock`),
    sessionFile,
    entries,
    isStreaming,
  });
  const context = yield* Layer.build(
    WorkmuxPiConnection.layer.pipe(
      Layer.provideMerge(WorkmuxPiPanes.layer),
      Layer.provideMerge(WorkmuxPanes.layer),
      Layer.provide(ServerSettings.layerTest({ workmuxThreads: true })),
      Layer.provide(ServerConfig.layerTest(root, path.join(root, "t3"))),
    ),
  ).pipe(
    Effect.provideService(HostProcess.Environment, { XDG_STATE_HOME: path.join(root, "state") }),
  );
  const panes = yield* WorkmuxPanes.WorkmuxPanes.pipe(Effect.provide(context));
  const host = yield* PiSessionHost.pipe(Effect.provide(context));
  const connection = yield* host.attach({
    sessionFile,
    environment: { PI_CODING_AGENT_DIR: root },
  });
  if (connection === undefined) return yield* Effect.die("No pane has the session open");
  /** What the run shows up to and including the event `until`. */
  const shown = Effect.fnUntraced(function* (until: string) {
    const seen: Array<string> = [];
    while (seen.at(-1) !== until) {
      const event = yield* Queue.take(connection.events);
      const message = event.message as { role?: string; content?: Array<{ text: string }> };
      if (event.type === "agent_start" || event.type === "agent_settled") seen.push(event.type);
      if (event.type === "message_end") seen.push(message.content?.[0]?.text ?? "");
    }
    return seen;
  });
  return {
    broadcast: pi.broadcast,
    cursor: () => panes.cursor(sessionFile),
    held: () => panes.follower(sessionFile)?.held,
    offer: (prompt: string, offset: number) =>
      panes.offerAdoption(sessionFile, { threadId, prompt, uuid: `session:${offset}`, offset }),
    prompt: (message: string) => connection.send({ type: "prompt", id: message, message }),
    requests: pi.requests,
    setCursor: (offset: number) => panes.setCursor(sessionFile, { offset, inTurn: true }),
    shown,
  };
});

it("tells prompts, messages added to a turn, and extension wake-ups apart", () => {
  const wake = (id: string) => ({ type: "custom_message", id, content: `Task ${id} done` });
  const inputs = (entries: ReadonlyArray<object>, inTurn = false) => {
    const result = piTurnInputs("session", entries, 5, inTurn);
    return {
      ...result,
      inputs: result.inputs.map(({ event, start }) => [event.type, event.text, event.human, start]),
    };
  };
  assert.deepStrictEqual(
    inputs([
      user("u1", "Build it"),
      reply("a1", "Running", "toolUse"),
      user("u2", "And test it"),
      wake("w1"),
      reply("a2", "Done"),
      wake("w2"),
      reply("a3", "Noted"),
      wake("w3"),
    ]),
    {
      inputs: [
        ["prompt", "Build it", true, 5],
        ["steer", "And test it", true, 7],
        ["prompt", "Task w2 done", false, 10],
      ],
      inTurn: false,
      // Whether it started a turn or only left a note shows with what follows.
      undecidedAt: 12,
    },
  );
});

it.live("follows a prompt typed in the terminal instead of sending it to Pi again", () =>
  Effect.gen(function* () {
    const pane = yield* openPane([
      user("u1", "Build it"),
      reply("a1", "Built"),
      user("u2", "Next"),
      reply("a2", "Next done"),
    ]);
    yield* pane.offer("Build it", 0);
    yield* pane.prompt("Build it");
    // The next prompt gets a run of its own.
    assert.deepStrictEqual(yield* pane.shown("agent_settled"), [
      "agent_start",
      "Built",
      "agent_settled",
    ]);
    assert.deepStrictEqual(pane.cursor(), { offset: 2, inTurn: false });
    yield* pane.offer("Next", 2);
    yield* pane.prompt("Next");
    assert.include(yield* pane.shown("agent_settled"), "Next done");
    assert.strictEqual(yield* Queue.size(pane.requests), 0);
  }).pipe(Effect.scoped, Effect.provide(layerNode)),
);

it.live("waits at a message typed into the turn until its run has it", () =>
  Effect.gen(function* () {
    const pane = yield* openPane(
      [user("u1", "Build it"), reply("a1", "Running", "toolUse"), user("u2", "And test it")],
      { isStreaming: true },
    );
    yield* pane.offer("Build it", 0);
    yield* pane.prompt("Build it");
    assert.deepStrictEqual(yield* pane.shown("Running"), ["agent_start", "Running"]);
    yield* pane.offer("And test it", 2);
    yield* pane.prompt("And test it");
    yield* pane.broadcast({
      type: "entries",
      from: 3,
      entries: [reply("a2", "Built and tested")],
      sent: [],
    });
    yield* pane.broadcast({ type: "agent_settled", aborted: false });
    assert.deepStrictEqual(yield* pane.shown("agent_settled"), [
      "Built and tested",
      "agent_settled",
    ]);
    assert.strictEqual(yield* Queue.size(pane.requests), 0);
  }).pipe(Effect.scoped, Effect.provide(layerNode)),
);

it.live("picks an interrupted turn up from the cursor after a T3 restart", () =>
  Effect.gen(function* () {
    const pane = yield* openPane([
      user("u1", "Build it"),
      reply("a1", "Running", "toolUse"),
      reply("a2", "Built"),
      user("u2", "Typed while T3 was down"),
    ]);
    yield* pane.setCursor(2);
    yield* pane.prompt(CONTINUE_PROMPT);
    assert.deepStrictEqual(yield* pane.shown("agent_settled"), [
      "agent_start",
      "Built",
      "agent_settled",
    ]);
    // The next prompt stays in front of the cursor, so it still gets a run.
    assert.deepStrictEqual(pane.cursor(), { offset: 3, inTurn: false });
    assert.strictEqual(yield* Queue.size(pane.requests), 0);
  }).pipe(Effect.scoped, Effect.provide(layerNode)),
);
