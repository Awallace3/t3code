import {
  piHome,
  PiRpcError,
  PiSessionHost,
  piRecordString,
  resolvePiAgentDir,
  type PiRpcConnection,
  type PiRpcRecord,
} from "@t3tools/provider-pi/server/pane";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { CONTINUE_PROMPT } from "../orchestration-v2/RestartContinuation.ts";
import { field, text } from "../orchestration-v2/unknownField.ts";
import { piContinues, piEntryEvents, piEntryRole, piTurnEntries } from "./PiSession.ts";
import * as WorkmuxPanes from "./WorkmuxPanes.ts";
import * as WorkmuxPiPanes from "./WorkmuxPiPanes.ts";

/** How long a message typed into the running turn waits for the bridge to add it to the T3 run. */
const STEER_HOLD = "10 seconds";
/** T3's own Pi reports a prompt as streaming only once it got through its extensions. */
const PROMPT_GRACE_MS = 10_000;

/** One step of a pane's session, in order: an entry it stored, or something it is doing. */
type PaneStep =
  | { readonly index: number; readonly entry: unknown; readonly sent: boolean }
  | { readonly live: PiRpcRecord };

interface FollowedTurn {
  /** The message typed in the terminal that this turn is for. */
  readonly adopted: number | undefined;
  /** Messages typed into this turn that are part of its T3 run now. */
  readonly joined: Set<number>;
  readonly steps: Array<PaneStep>;
  /** The next entry to show. */
  cursor: number;
  /** Set once the pane answers from the turn's first entry; earlier messages are not this turn's. */
  following: boolean;
  /** Prompts T3 sent that Pi has not taken yet. */
  outstanding: number;
  begun: boolean;
  /** Whether Pi goes on after the last entry shown. */
  open: boolean;
  failed: boolean;
  streaming: boolean;
  held: boolean;
  readonly runningTools: Set<string>;
}

const isUser = (step: PaneStep | undefined): boolean =>
  step !== undefined && "entry" in step && piEntryRole(step.entry) === "user";

/**
 * Speaks Pi's RPC protocol to T3's adapter on behalf of a Pi that runs in a terminal. T3 only sees
 * the turns its runs are for: the bridge starts a run for each prompt typed in the terminal, and
 * that run follows the prompt from its place in the session instead of sending it again.
 */
const openPaneConnection = Effect.fn("WorkmuxPiConnection.open")(function* (
  pane: WorkmuxPiPanes.PiPane,
) {
  const panes = yield* WorkmuxPanes.WorkmuxPanes;
  const piPanes = yield* WorkmuxPiPanes.WorkmuxPiPanes;
  const client = yield* piPanes.connect(pane);
  const scope = yield* Effect.scope;
  const events = yield* Queue.unbounded<PiRpcRecord, PiRpcError>();
  const exited = yield* Deferred.make<number, PiRpcError>();
  const permit = yield* Semaphore.make(1);
  const key = pane.sessionFile;
  let turn: FollowedTurn | undefined;
  let follows = 0;

  const emit = (event: PiRpcRecord) => Queue.offer(events, event);
  const respond = (record: PiRpcRecord, result: { data?: unknown; error?: string }) =>
    emit({
      ...(record.id === undefined ? {} : { id: record.id }),
      type: "response",
      command: record.type,
      success: result.error === undefined,
      ...result,
    });

  const setHeld = (current: FollowedTurn, held: boolean) => {
    current.held = held;
    panes.setFollower(key, { held });
  };

  const endTurn = Effect.fnUntraced(function* (current: FollowedTurn, aborted = false) {
    turn = undefined;
    yield* panes.setCursor(key, { offset: current.cursor, inTurn: false });
    panes.setFollower(key, undefined);
    yield* emit({ type: "agent_settled", aborted });
  });

  const begin = Effect.fnUntraced(function* (current: FollowedTurn) {
    if (current.begun) return;
    current.begun = true;
    yield* emit({ type: "agent_start" });
  });

  const showLive = Effect.fnUntraced(function* (current: FollowedTurn, event: PiRpcRecord) {
    const toolCallId = piRecordString(event, "toolCallId");
    switch (event.type) {
      case "agent_start":
        return yield* begin(current);
      case "message_start":
        current.streaming = true;
        break;
      case "message_update":
        // A message that was already under way shows once it is complete.
        if (!current.streaming) return;
        break;
      case "tool_execution_start":
        if (toolCallId === undefined || current.runningTools.has(toolCallId)) return;
        current.runningTools.add(toolCallId);
        break;
      case "tool_execution_end":
        if (toolCallId === undefined || !current.runningTools.delete(toolCallId)) return;
        break;
      case "agent_settled":
        // A prompt sent while Pi was finishing starts it again.
        if (current.outstanding === 0) return yield* endTurn(current, event.aborted === true);
        break;
      default:
    }
    yield* emit(event);
  });

  const showEntry = Effect.fnUntraced(function* (current: FollowedTurn, entry: unknown) {
    const isReply = piEntryRole(entry) === "assistant";
    for (const event of piEntryEvents(entry)) {
      if (event.type === "message_start" && isReply && current.streaming) continue;
      const toolCallId = piRecordString(event, "toolCallId");
      if (event.type === "tool_execution_start" && toolCallId !== undefined) {
        if (current.runningTools.has(toolCallId)) continue;
        current.runningTools.add(toolCallId);
      }
      if (event.type === "tool_execution_end" && toolCallId !== undefined) {
        if (!current.runningTools.delete(toolCallId)) continue;
      }
      yield* emit(event);
    }
    if (!isReply) return;
    current.streaming = false;
    current.open = piContinues(entry);
    const failed = field(field(entry, "message"), "stopReason") === "error";
    // Pi tells extensions nothing about its retries, and the adapter keeps a failure until then.
    if (current.failed && !failed) yield* emit({ type: "auto_retry_end", success: true });
    current.failed = failed;
  });

  /** Shows what the pane did, up to a message typed in the terminal that needs a run first. */
  const drain = Effect.fnUntraced(function* () {
    const current = turn;
    if (current === undefined || !current.following) return;
    const cursor = current.cursor;
    while (turn === current && !current.held) {
      const step = current.steps[0];
      if (step === undefined) break;
      if ("live" in step) {
        current.steps.shift();
        yield* showLive(current, step.live);
        continue;
      }
      if (isUser(step)) {
        if (step.sent) {
          current.outstanding = Math.max(0, current.outstanding - 1);
        } else if (step.index !== current.adopted && !current.joined.has(step.index)) {
          if (!current.open && current.outstanding === 0) {
            // It starts the next turn, which gets its own run.
            yield* endTurn(current);
            return;
          }
          setHeld(current, true);
          yield* Effect.sleep(STEER_HOLD).pipe(
            Effect.andThen(releaseHold(current, step.index)),
            Effect.forkIn(scope),
          );
          break;
        }
        current.open = true;
      }
      current.steps.shift();
      current.cursor = step.index + 1;
      if (piEntryRole(step.entry) !== undefined) yield* begin(current);
      yield* showEntry(current, step.entry);
    }
    if (turn === current && current.cursor !== cursor) {
      yield* panes.setCursor(key, { offset: current.cursor, inTurn: true });
    }
  });

  const release = Effect.fnUntraced(function* (current: FollowedTurn, index: number) {
    const step = current.steps[0];
    if (turn !== current || !current.held || step === undefined) return;
    if (!("index" in step) || step.index !== index) return;
    setHeld(current, false);
    current.joined.add(index);
    yield* drain();
  });
  function releaseHold(current: FollowedTurn, index: number): Effect.Effect<void> {
    return permit.withPermit(release(current, index));
  }

  const receive = Effect.fnUntraced(function* (record: PiRpcRecord) {
    const current = turn;
    if (current === undefined) return;
    if (record.type === "response") {
      if (record.id !== `t3-follow-${follows}`) return;
      const page = yield* WorkmuxPiPanes.decodePiPaneEntries(record.data).pipe(Effect.option);
      if (Option.isNone(page)) return;
      current.following = true;
      addEntries(current, page.value);
      // Without a prompt on its way, an idle Pi will not say again that it settled.
      if (!page.value.state.isStreaming && current.outstanding === 0) {
        current.steps.push({ live: { type: "agent_settled" } });
      }
    } else if (!current.following) {
      return;
    } else if (record.type === "entries") {
      addEntries(current, {
        from: Number(record.from),
        entries: Array.isArray(record.entries) ? record.entries : [],
        sent: Array.isArray(record.sent) ? record.sent : [],
      });
    } else {
      current.steps.push({ live: record });
    }
    yield* drain();
  });

  const addEntries = (
    current: FollowedTurn,
    page: Pick<WorkmuxPiPanes.PiPaneEntries, "from" | "entries" | "sent">,
  ) => {
    for (const [offset, entry] of page.entries.entries()) {
      current.steps.push({
        index: page.from + offset,
        entry,
        sent: page.sent.includes(text(field(entry, "id")) ?? ""),
      });
    }
  };

  const startTurn = Effect.fnUntraced(function* (input: {
    readonly from: number;
    readonly adopted?: number;
    readonly outstanding: number;
    readonly open: boolean;
  }) {
    turn = {
      adopted: input.adopted,
      joined: new Set(),
      steps: [],
      cursor: input.from,
      following: false,
      outstanding: input.outstanding,
      begun: false,
      open: input.open,
      failed: false,
      streaming: false,
      held: false,
      runningTools: new Set(),
    };
    panes.setFollower(key, { held: false });
    follows += 1;
    yield* client.send({ type: "follow", id: `t3-follow-${follows}`, from: input.from });
  });

  const nextEntry = Effect.fnUntraced(function* () {
    const cursor = panes.cursor(key);
    if (cursor !== undefined) return cursor.offset;
    const state = yield* client.request({ type: "get_state" });
    return Number(field(state, "entryCount"));
  });

  const prompt = Effect.fn("WorkmuxPiConnection.prompt")(function* (record: PiRpcRecord) {
    const message = piRecordString(record, "message") ?? "";
    // Commands of the extension T3's own Pi loads: they set up things the terminal's Pi keeps.
    if (message.startsWith("/t3-")) {
      yield* respond(record, { data: { disposition: "handled" } });
      return;
    }
    const adopted = yield* panes.claimAdoption(key, message);
    const current = turn;
    if (adopted !== undefined) {
      yield* respond(record, { data: { disposition: "started" } });
      if (current === undefined) {
        yield* startTurn({
          from: adopted.offset,
          adopted: adopted.offset,
          outstanding: 0,
          open: false,
        });
        return;
      }
      current.joined.add(adopted.offset);
      yield* release(current, adopted.offset);
      return;
    }
    if (message.startsWith(CONTINUE_PROMPT)) {
      // T3 restarted, but the turn it was following is still in the pane, or has ended there since.
      yield* respond(record, { data: { disposition: "started" } });
      if (current === undefined) {
        yield* startTurn({ from: yield* nextEntry(), outstanding: 0, open: true });
      }
      return;
    }
    if (current === undefined) {
      yield* startTurn({ from: yield* nextEntry(), outstanding: 1, open: false });
    } else {
      current.outstanding += 1;
    }
    const following = turn;
    // Pi answers when it starts, which can take as long as its extensions do.
    yield* client.request({ type: "prompt", message, images: record.images }).pipe(
      Effect.result,
      Effect.flatMap((result) =>
        permit.withPermit(
          Effect.gen(function* () {
            if (Result.isSuccess(result)) {
              const handled = piRecordString(result.success, "disposition") === "handled";
              if (following !== undefined && handled) following.outstanding -= 1;
              yield* respond(record, { data: result.success });
              return;
            }
            const { detail } = result.failure;
            yield* respond(record, { error: detail ?? "Pi is no longer in its terminal" });
            if (following === undefined) return;
            following.outstanding -= 1;
            if (turn === following && current === undefined) yield* endTurn(following);
          }),
        ),
      ),
      Effect.forkIn(scope),
    );
  });

  const compact = Effect.fnUntraced(function* (record: PiRpcRecord) {
    if (turn === undefined) {
      yield* startTurn({ from: yield* nextEntry(), outstanding: 1, open: false });
    } else {
      turn.outstanding += 1;
    }
    const following = turn;
    yield* client.request(record).pipe(
      Effect.matchEffect({
        onSuccess: () => respond(record, {}),
        onFailure: (error) => respond(record, { error: error.detail ?? "Pi compact failed" }),
      }),
      Effect.ensuring(
        Effect.sync(() => {
          if (following !== undefined) following.outstanding -= 1;
        }),
      ),
      Effect.forkIn(scope),
    );
  });

  const send: PiRpcConnection["send"] = (record) => {
    if (record.type === "prompt") return permit.withPermit(prompt(record));
    if (record.type === "compact") return permit.withPermit(compact(record));
    // Pi's dialogs are open in the terminal and get their answers there.
    return Effect.void;
  };

  const abort = Effect.fnUntraced(function* () {
    const current = turn;
    if (current !== undefined) current.outstanding = 0;
    yield* client.request({ type: "abort" });
    yield* permit.withPermit(
      Effect.gen(function* () {
        // Pi had nothing to stop, so it reports no end either.
        if (current !== undefined && turn === current) yield* endTurn(current, true);
      }),
    );
  });

  const readState = Effect.fnUntraced(function* () {
    const state = yield* client.request({ type: "get_state" });
    return yield* permit.withPermit(
      Effect.gen(function* () {
        const current = turn;
        const busy =
          current !== undefined &&
          (!current.following ||
            current.steps.length > 0 ||
            current.outstanding > 0 ||
            field(state, "isStreaming") === true);
        // A command that only did something in the terminal leaves nothing to follow.
        if (current !== undefined && !busy) {
          turn = undefined;
          yield* panes.setCursor(key, { offset: current.cursor, inTurn: false });
          panes.setFollower(key, undefined);
        }
        return { ...(state as object), isStreaming: busy, pendingMessageCount: 0 };
      }),
    );
  });

  const readModel = Effect.map(client.request({ type: "get_state" }), (state) =>
    field(state, "model"),
  );

  const request: PiRpcConnection["request"] = (record) => {
    switch (record.type) {
      case "get_state":
        return readState();
      case "prompt":
        return Effect.succeed({ disposition: "handled" });
      case "abort":
        return abort();
      case "get_session_stats":
        return client.request({ type: "get_state" });
      // The terminal's Pi keeps the model, name and queue it has there.
      case "set_model":
        return readModel;
      case "get_available_models":
        return Effect.map(readModel, (model) => ({ models: [model] }));
      case "set_thinking_level":
      case "set_session_name":
        return Effect.undefined;
      case "clear_queue":
        return Effect.succeed({ steering: [], followUp: [] });
      case "get_messages":
        return client.request({ type: "get_branch" }).pipe(
          Effect.map((data) => {
            const entries = field(data, "entries");
            return {
              messages: (Array.isArray(entries) ? entries : []).flatMap((entry) =>
                piEntryRole(entry) === undefined ? [] : [field(entry, "message")],
              ),
            };
          }),
        );
      case "get_entries":
        return client.request(record).pipe(
          Effect.flatMap((data) =>
            WorkmuxPiPanes.decodePiPaneEntries(data).pipe(
              Effect.mapError((cause) => new PiRpcError({ operation: "get_entries", cause })),
            ),
          ),
          Effect.map(({ from, entries, state }) => {
            // Pi can already be a turn further than the one that asks.
            const shown = entries.slice(
              0,
              Math.max(0, (panes.cursor(key)?.offset ?? Infinity) - from),
            );
            return {
              entries: shown,
              leafId:
                shown.length === entries.length
                  ? state.leafId
                  : (text(field(shown.at(-1), "id")) ?? record.since ?? null),
            };
          }),
        );
      case "get_commands":
        return client.request(record);
      default:
        return Effect.fail(
          new PiRpcError({
            operation: String(record.type),
            detail: "not available while Pi has this session open in a terminal",
          }),
        );
    }
  };

  yield* Stream.fromQueue(client.messages).pipe(
    Stream.runForEach((record) => permit.withPermit(receive(record))),
    Effect.ignoreCause,
    Effect.ensuring(
      Effect.gen(function* () {
        turn = undefined;
        panes.setFollower(key, undefined);
        yield* Queue.fail(
          events,
          new PiRpcError({ operation: "read", detail: "Pi closed the session in its terminal" }),
        );
        yield* Deferred.succeed(exited, 0);
      }),
    ),
    Effect.forkIn(scope),
  );

  return {
    send,
    request,
    events,
    exited: Deferred.await(exited),
    // Pi belongs to the terminal: this stops its turn and leaves it open.
    terminate: Effect.gen(function* () {
      if (turn !== undefined) yield* client.send({ type: "abort" });
      turn = undefined;
      panes.setFollower(key, undefined);
      yield* Queue.fail(events, new PiRpcError({ operation: "terminate" }));
    }).pipe(Effect.ignore),
  } satisfies PiRpcConnection;
});

/**
 * Pi loads a session's file once and appends to it, so a second Pi on it would not see the first
 * one's turns. This is where T3 starts Pi for a thread, so here a live pane always wins.
 */
export const layer = Layer.effect(
  PiSessionHost,
  Effect.gen(function* () {
    const panes = yield* WorkmuxPanes.WorkmuxPanes;
    const piPanes = yield* WorkmuxPiPanes.WorkmuxPiPanes;
    const path = yield* Path.Path;
    const hostHome = yield* HostProcess.HomeDirectory;
    const platform = yield* HostProcess.Platform;

    const findPane = (environment: NodeJS.ProcessEnv, sessionFile: string) =>
      resolvePiAgentDir(environment, piHome(environment, hostHome, platform)).pipe(
        Effect.provideService(Path.Path, path),
        Effect.flatMap((agentDir) => piPanes.find({ agentDir, sessionFile })),
      );

    return PiSessionHost.of({
      attach: Effect.fn("WorkmuxPiConnection.attach")(function* ({ environment, sessionFile }) {
        const pane = yield* findPane(environment, sessionFile);
        if (pane === undefined) return undefined;
        return yield* openPaneConnection(pane).pipe(
          Effect.provideService(WorkmuxPanes.WorkmuxPanes, panes),
          Effect.provideService(WorkmuxPiPanes.WorkmuxPiPanes, piPanes),
        );
      }),
      started: Effect.fn("WorkmuxPiConnection.started")(function* ({ connection, environment }) {
        let sessionFile: string | undefined;
        let untrack = () => {};
        let promptedAt = 0;

        const closeIfIdle = Effect.gen(function* () {
          if ((yield* Clock.currentTimeMillis) - promptedAt < PROMPT_GRACE_MS) return;
          const state = yield* connection.request({ type: "get_state" }, 2_000);
          if (field(state, "isStreaming") === false) yield* connection.terminate;
        }).pipe(Effect.ignore);

        const track = (state: unknown) => {
          const file = piRecordString(state, "sessionFile");
          if (file === undefined || file === sessionFile) return;
          untrack();
          sessionFile = file;
          untrack = panes.trackOwnProcess(file, closeIfIdle);
        };
        yield* connection.exited.pipe(
          Effect.ignore,
          Effect.ensuring(Effect.sync(() => untrack())),
          Effect.forkScoped,
        );
        yield* Effect.addFinalizer(() => Effect.sync(() => untrack()));

        /** The terminal's Pi quit before the run for its prompt began. The prompt already ran. */
        const showAdopted = Effect.fnUntraced(function* (record: PiRpcRecord, offset: number) {
          const entries = yield* connection.request({ type: "get_entries" }).pipe(
            Effect.map((data) => field(data, "entries")),
            Effect.orElseSucceed(() => undefined),
          );
          yield* Queue.offerAll(connection.events, [
            { id: record.id, type: "response", command: "prompt", success: true },
            { type: "agent_start" },
            ...piTurnEntries(Array.isArray(entries) ? entries : [], offset).flatMap(piEntryEvents),
            { type: "agent_settled" },
          ]);
        });

        return {
          ...connection,
          send: Effect.fnUntraced(function* (record) {
            if (record.type === "prompt" && sessionFile !== undefined) {
              const adopted = yield* panes.claimAdoption(
                sessionFile,
                piRecordString(record, "message") ?? "",
              );
              if (adopted !== undefined) return yield* showAdopted(record, adopted.offset);
              promptedAt = yield* Clock.currentTimeMillis;
              yield* panes.clearCursor(sessionFile);
            }
            yield* connection.send(record);
          }),
          request: Effect.fnUntraced(function* (record, timeoutMs) {
            const target =
              record.type === "switch_session" ? piRecordString(record, "sessionPath") : undefined;
            if (target !== undefined && (yield* findPane(environment, target)) !== undefined) {
              return yield* new PiRpcError({
                operation: "switch_session",
                detail: "a terminal has this session open",
              });
            }
            const data = yield* connection.request(record, timeoutMs);
            if (record.type === "get_state") track(data);
            return data;
          }),
        } satisfies PiRpcConnection;
      }),
    });
  }),
);
