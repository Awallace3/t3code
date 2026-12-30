import * as NodeNet from "node:net";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import {
  PI_PANE_EXTENSION_SOURCE,
  PI_PANE_PROTOCOL,
  PiRpcError,
  type PiRpcRecord,
} from "@t3tools/provider-pi/server/pane";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { isProcessAlive } from "../serverRuntimeState.ts";
import * as WorkmuxPanes from "./WorkmuxPanes.ts";

const EXTENSION_FILE = "t3code-pane.ts";
const REQUEST_TIMEOUT = "10 seconds";

const PiPaneState = Schema.Struct({
  protocol: Schema.Number,
  tmux: Schema.Struct({ socket: Schema.String, pane: Schema.String }),
  sessionId: Schema.String,
  sessionFile: Schema.String,
  cwd: Schema.String,
  entryCount: Schema.Number,
  leafId: Schema.NullOr(Schema.String),
  isStreaming: Schema.Boolean,
  model: Schema.optional(Schema.Unknown),
  thinkingLevel: Schema.optional(Schema.Unknown),
  contextUsage: Schema.optional(Schema.Unknown),
});
export type PiPaneState = typeof PiPaneState.Type;
const decodeState = Schema.decodeUnknownEffect(PiPaneState);

const PiPaneEntries = Schema.Struct({
  from: Schema.Number,
  entries: Schema.Array(Schema.Unknown),
  /** The user messages among them that came from T3. */
  sent: Schema.Array(Schema.String),
  state: PiPaneState,
});
export type PiPaneEntries = typeof PiPaneEntries.Type;
export const decodePiPaneEntries = Schema.decodeUnknownEffect(PiPaneEntries);

const decodeRecord = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** What the polls keep of a pane. Whether Pi is busy changes without them noticing. */
export interface PiPane extends Pick<
  PiPaneState,
  "tmux" | "sessionId" | "sessionFile" | "cwd" | "entryCount"
> {
  readonly socketPath: string;
  readonly label: string;
}

export interface PiPaneClient {
  readonly send: (record: PiRpcRecord) => Effect.Effect<void, PiRpcError>;
  readonly request: (record: PiRpcRecord) => Effect.Effect<unknown, PiRpcError>;
  /** Everything but the answers to `request`. Fails when Pi quits or leaves the session. */
  readonly messages: Queue.Queue<PiRpcRecord, PiRpcError>;
}

const connect = Effect.fnUntraced(function* (socketPath: string) {
  const messages = yield* Queue.unbounded<PiRpcRecord, PiRpcError>();
  const pending = new Map<
    string,
    { operation: string; reply: Deferred.Deferred<unknown, PiRpcError> }
  >();
  const gone = yield* Deferred.make<never, PiRpcError>();
  let nextId = 0;

  const receive = (line: string) => {
    const record = Option.getOrUndefined(decodeRecord(line));
    if (record === undefined) return;
    const request = typeof record.id === "string" ? pending.get(record.id) : undefined;
    if (request === undefined) {
      Queue.offerUnsafe(messages, record);
      return;
    }
    pending.delete(record.id as string);
    Deferred.doneUnsafe(
      request.reply,
      record.success === true
        ? Effect.succeed(record.data)
        : Effect.fail(
            new PiRpcError({ operation: request.operation, detail: String(record.error) }),
          ),
    );
  };

  const socket = yield* Effect.acquireRelease(
    Effect.callback<NodeNet.Socket, PiRpcError>((resume) => {
      const candidate = NodeNet.createConnection(socketPath);
      const failed = (cause: Error) => {
        candidate.destroy();
        resume(Effect.fail(new PiRpcError({ operation: "read", cause })));
      };
      candidate.once("error", failed);
      candidate.once("connect", () => {
        candidate.off("error", failed);
        let parts: Array<string> = [];
        candidate.setEncoding("utf8");
        candidate.on("data", (chunk: string) => {
          let start = 0;
          for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", start)) {
            parts.push(chunk.slice(start, end));
            receive(parts.join(""));
            parts = [];
            start = end + 1;
          }
          if (start < chunk.length) parts.push(chunk.slice(start));
        });
        candidate.on("error", () => candidate.destroy());
        candidate.on("close", () => {
          const error = new PiRpcError({
            operation: "read",
            detail: "Pi closed the session in its terminal",
          });
          Deferred.doneUnsafe(gone, Effect.fail(error));
          Queue.failCauseUnsafe(messages, Cause.fail(error));
        });
        resume(Effect.succeed(candidate));
      });
      return Effect.sync(() => candidate.destroy());
    }),
    (open) => Effect.sync(() => open.destroy()),
  );

  const send: PiPaneClient["send"] = (record) =>
    Effect.suspend(() => {
      if (socket.destroyed) return Deferred.await(gone);
      socket.write(`${encodeJson(record)}\n`);
      return Effect.void;
    });

  return {
    send,
    request: Effect.fnUntraced(function* (record) {
      const id = `t3-pane-${nextId++}`;
      const operation = String(record.type);
      const reply = yield* Deferred.make<unknown, PiRpcError>();
      pending.set(id, { operation, reply });
      return yield* send({ ...record, id }).pipe(
        Effect.andThen(Effect.raceFirst(Deferred.await(reply), Deferred.await(gone))),
        Effect.ensuring(Effect.sync(() => pending.delete(id))),
      );
    }),
    messages,
  } satisfies PiPaneClient;
});

/**
 * The Pi sessions open in tmux panes. T3's extension in each one listens on a socket in Pi's config
 * directory, because Pi itself neither says which session a terminal has open nor takes prompts.
 */
export class WorkmuxPiPanes extends Context.Service<
  WorkmuxPiPanes,
  {
    /** Keeps T3's extension in Pi's config directory while the setting is on. */
    readonly syncExtension: (agentDir: string) => Effect.Effect<void>;
    /** Panes workmux knows, or none while the setting is off. */
    readonly list: (agentDir: string) => Effect.Effect<ReadonlyArray<PiPane>>;
    /** The pane that has a session open, whether or not workmux knows it. */
    readonly find: (input: {
      readonly agentDir: string;
      readonly sessionFile: string;
    }) => Effect.Effect<PiPane | undefined>;
    readonly connect: (pane: PiPane) => Effect.Effect<PiPaneClient, PiRpcError, Scope.Scope>;
    readonly entriesFrom: (
      pane: PiPane,
      from: number,
    ) => Effect.Effect<PiPaneEntries, PiRpcError | Schema.SchemaError>;
  }
>()("t3/workmux/WorkmuxPiPanes") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const panes = yield* WorkmuxPanes.WorkmuxPanes;
  const installedIn = new Set<string>();
  const known = new Map<
    string,
    { readonly state: PiPaneState; readonly stamp: string | undefined }
  >();

  const ask = Effect.fnUntraced(function* (socketPath: string, record: PiRpcRecord) {
    const client = yield* connect(socketPath);
    return yield* client.request(record);
  }, Effect.scoped);

  // Untraced below: the bridge polls these.
  const fileStamp = (filePath: string) =>
    fileSystem.stat(filePath).pipe(
      Effect.map(
        ({ ino, mtime, size }) =>
          `${Option.getOrUndefined(ino)}:${Option.getOrUndefined(mtime)?.getTime()}:${size}`,
      ),
      Effect.orElseSucceed(() => undefined),
    );

  /**
   * Pi appends every entry to its session file, and opens a new socket for another session, so a
   * pane needs asking only when one of the two changed. Answers take longer the longer the session.
   */
  const stateStamp = Effect.fnUntraced(function* (socketPath: string, sessionFile: string) {
    const session = yield* fileStamp(sessionFile);
    return session === undefined ? undefined : `${yield* fileStamp(socketPath)} ${session}`;
  });

  const readState = Effect.fnUntraced(function* (socketPath: string) {
    const last = known.get(socketPath);
    // Taken before asking, so an entry that lands in between is asked for next time.
    const stamp =
      last === undefined ? undefined : yield* stateStamp(socketPath, last.state.sessionFile);
    if (last !== undefined && stamp !== undefined && stamp === last.stamp) return last.state;
    const answer = yield* ask(socketPath, { type: "get_state" }).pipe(
      Effect.flatMap(decodeState),
      Effect.timeoutOption(REQUEST_TIMEOUT),
      Effect.orElseSucceed(() => Option.none<PiPaneState>()),
    );
    if (Option.isNone(answer)) {
      known.delete(socketPath);
      return undefined;
    }
    const state = answer.value;
    const isSameFile = state.sessionFile === last?.state.sessionFile;
    known.set(socketPath, { state, stamp: isSameFile ? stamp : undefined });
    return state;
  });

  const openSessions = Effect.fnUntraced(function* (agentDir: string) {
    if (!(yield* panes.enabled)) return [];
    const directory = path.join(agentDir, "t3code");
    const names = yield* fileSystem
      .readDirectory(directory)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    const sessions = yield* Effect.forEach(
      names.filter((name) => name.endsWith(".sock")),
      Effect.fnUntraced(function* (name) {
        const socketPath = path.join(directory, name);
        if (!isProcessAlive(Number.parseInt(name, 10))) {
          known.delete(socketPath);
          yield* fileSystem.remove(socketPath).pipe(Effect.ignore);
          return undefined;
        }
        const state = yield* readState(socketPath);
        return state?.protocol === PI_PANE_PROTOCOL ? { ...state, socketPath } : undefined;
      }),
      { concurrency: 8 },
    );
    return sessions.filter((session) => session !== undefined);
  });

  return WorkmuxPiPanes.of({
    syncExtension: Effect.fnUntraced(function* (agentDir) {
      const filePath = path.join(agentDir, "extensions", EXTENSION_FILE);
      if (!(yield* panes.enabled)) {
        // Only what this server turned on: another one may use the same Pi.
        if (installedIn.delete(agentDir)) yield* fileSystem.remove(filePath).pipe(Effect.ignore);
        return;
      }
      if (installedIn.has(agentDir)) return;
      // Without a config directory there is no Pi to extend.
      if (!(yield* fileSystem.exists(agentDir).pipe(Effect.orElseSucceed(() => false)))) return;
      installedIn.add(agentDir);
      const current = yield* fileSystem
        .readFileString(filePath)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (current === PI_PANE_EXTENSION_SOURCE) return;
      yield* writeFileStringAtomically({ filePath, contents: PI_PANE_EXTENSION_SOURCE }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.catch((cause) =>
          Effect.logWarning("Could not add T3 Code's extension to Pi", { filePath, cause }),
        ),
      );
    }),
    list: Effect.fnUntraced(function* (agentDir) {
      const sessions = yield* openSessions(agentDir);
      if (sessions.length === 0) return [];
      const agents = yield* panes.agents;
      return sessions.flatMap((session) => {
        const agent = agents.find(
          ({ kind, paneId, tmuxSocket }) =>
            kind === "pi" && paneId === session.tmux.pane && tmuxSocket === session.tmux.socket,
        );
        return agent === undefined ? [] : [{ ...session, label: agent.label }];
      });
    }),
    find: Effect.fnUntraced(function* ({ agentDir, sessionFile }) {
      const session = (yield* openSessions(agentDir)).find(
        (candidate) => candidate.sessionFile === sessionFile,
      );
      return session === undefined ? undefined : { ...session, label: session.tmux.pane };
    }),
    connect: Effect.fn("WorkmuxPiPanes.connect")((pane) => connect(pane.socketPath)),
    entriesFrom: Effect.fn("WorkmuxPiPanes.entriesFrom")((pane, from) =>
      ask(pane.socketPath, { type: "get_entries", from }).pipe(Effect.flatMap(decodePiPaneEntries)),
    ),
  });
});

export const layer = Layer.effect(WorkmuxPiPanes, make);
