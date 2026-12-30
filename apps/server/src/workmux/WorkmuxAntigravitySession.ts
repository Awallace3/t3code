import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { CONTINUE_PROMPT } from "../orchestration-v2/RestartContinuation.ts";
import { field, text } from "../orchestration-v2/unknownField.ts";
import { AntigravitySessionHost } from "../provider/acp/AntigravitySessionHost.ts";
import {
  antigravityTurnInputs,
  readAntigravityTranscript,
  type AntigravityEvent,
  type AntigravityLine,
} from "./AntigravityTranscript.ts";
import { comparablePrompt } from "./ClaudeTranscript.ts";
import * as WorkmuxAntigravityPanes from "./WorkmuxAntigravityPanes.ts";
import * as WorkmuxPanes from "./WorkmuxPanes.ts";

const POLL_INTERVAL = "250 millis";
const POLLS_PER_PANE_CHECK = 4;
/** How long a message typed into the running turn waits for the bridge to add it to the T3 run. */
const STEER_HOLD_MS = 10_000;
/** agy records a prompt at once; a local command such as `/help` never is. */
const PROMPT_TIMEOUT_MS = 15_000;
/** A canceled tool call mostly ends the turn, but agy can also cancel one and go on. */
const CANCELED_TOOL_MS = 1_500;
/** Out of retries, agy records nothing more. */
const GAVE_UP_MS = 5_000;
/** A turn canceled before its first words leaves no record. */
const CANCEL_TIMEOUT_MS = 3_000;
/** In vim mode the first Escape only leaves insert mode. */
const ESCAPE_GAP = "500 millis";
const SEND_NOW_DELAY = "300 millis";
/** The first release with messages that join a running turn, which T3 checks for. */
const PROTOCOL_VERSION_OF_PANE = "1.5.0";

type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];
type Prompted = Deferred.Deferred<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
type ToolCalls = typeof import("../provider/acp/AntigravityChildWork.ts");

interface FollowedTurn {
  readonly prompt: string;
  /** Where the prompt is in the transcript, when it already was. A sent one is matched by text. */
  readonly nativeStart: number | undefined;
  readonly since: number;
  /** The run's prompts, the ones that joined it included. All end with the turn. */
  readonly prompts: Array<Prompted>;
  offset: number;
  started: boolean;
  lastEventAt: number;
  last: AntigravityEvent | undefined;
  error: string | undefined;
  /** Messages T3 added to this turn that the transcript has not shown yet. */
  readonly sentSteers: Array<string>;
  /** Places of messages typed in the terminal that are part of the run now. */
  readonly joined: Set<number>;
  heldSince: number | undefined;
  /** Set when the reply is over but a message T3 sent into it is still queued in agy. */
  steerDueSince: number | undefined;
  canceledAt: number | undefined;
  reportedWaiting: boolean;
  readonly openTools: Map<number, ToolCall>;
}

type ToolCall = Parameters<ToolCalls["transcriptToolCallToAcpState"]>[0]["call"];

const requestError = (method: string, errorMessage: string) =>
  new EffectAcpErrors.AcpRequestError({ code: -32603, method, errorMessage });

/**
 * Follows the agy conversation of a workmux pane as if it were T3's own `agy acp`: prompts are typed
 * into the pane, and what agy writes to its transcript comes back as session updates. The process
 * belongs to the terminal, so closing the scope only stops following it.
 */
const openPaneRuntime = Effect.fn("WorkmuxAntigravitySession.open")(function* (input: {
  readonly sessionId: string;
  readonly toolCalls: ToolCalls;
  readonly onTermination: (error: EffectAcpErrors.AcpError) => Effect.Effect<void>;
}) {
  const panes = yield* WorkmuxPanes.WorkmuxPanes;
  const antigravity = yield* WorkmuxAntigravityPanes.WorkmuxAntigravityPanes;
  const fileSystem = yield* FileSystem.FileSystem;
  const { sessionId } = input;
  const transcriptPath = antigravity.transcriptPath(sessionId);
  let turn: FollowedTurn | undefined;
  let gone = false;
  let project: Parameters<Runtime["handleSessionUpdate"]>[0] = () => Effect.void;

  const emit = (update: EffectAcpSchema.SessionUpdate) =>
    project({ sessionId, update }).pipe(Effect.ignore);
  const read = (offset: number) =>
    readAntigravityTranscript(transcriptPath, offset).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
    );

  const finish = Effect.fnUntraced(function* (
    current: FollowedTurn,
    end: { readonly stopReason: "end_turn" | "cancelled" } | { readonly error: string },
  ) {
    if (turn === current) turn = undefined;
    for (const prompted of current.prompts) {
      yield* "error" in end
        ? Deferred.fail(prompted, requestError("session/prompt", end.error))
        : Deferred.succeed(prompted, { stopReason: end.stopReason });
    }
  });

  const showTool = Effect.fnUntraced(function* (
    sessionUpdate: "tool_call" | "tool_call_update",
    step: number,
    call: ToolCall,
    result?: unknown,
  ) {
    const status = text(field(result, "status"));
    const { toolCall }: { readonly toolCall: AcpToolCallState } =
      input.toolCalls.transcriptToolCallToAcpState({
        toolCallId: `step-${step}`,
        call,
        resultStep:
          result === undefined
            ? undefined
            : {
                step_index: step,
                type: "GENERIC",
                // A command moved to the background is over for this turn. agy wakes when it ends.
                status: status === "RUNNING" ? "DONE" : status === "INVALID" ? "ERROR" : status,
                content: text(field(result, "content")),
                error: text(field(result, "error")),
              },
        finalize: false,
      });
    const { rawInput, rawOutput, locations, content } = toolCall.data;
    const exitCode = field(result, "exit_code");
    yield* emit({
      sessionUpdate,
      toolCallId: toolCall.toolCallId,
      // agy's own title for its checklist, which T3 shows as a plan.
      title: call.name === "update_steps" ? "Run update_steps" : (toolCall.title ?? call.name),
      kind: toolCall.kind ?? "other",
      status:
        toolCall.status === "completed" || toolCall.status === "failed"
          ? toolCall.status
          : "in_progress",
      rawInput,
      ...(rawOutput === undefined
        ? {}
        : {
            rawOutput:
              toolCall.kind === "execute"
                ? {
                    combinedOutput: rawOutput,
                    ...(typeof exitCode === "number" ? { exitCode } : {}),
                  }
                : rawOutput,
          }),
      ...(locations === undefined ? {} : { locations }),
      ...(content === undefined ? {} : { content }),
    } as EffectAcpSchema.SessionUpdate);
  });

  const showReply = Effect.fnUntraced(function* (current: FollowedTurn, record: unknown) {
    const step = Number(field(record, "step_index"));
    const thinking = text(field(record, "thinking"));
    const reply = text(field(record, "content"));
    if (thinking !== undefined) {
      yield* emit({
        sessionUpdate: "agent_thought_chunk",
        messageId: `step-${step}-thinking`,
        content: { type: "text", text: thinking },
      });
    }
    if (reply !== undefined) {
      yield* emit({
        sessionUpdate: "agent_message_chunk",
        messageId: `step-${step}`,
        content: { type: "text", text: reply },
      });
    }
    const calls = field(record, "tool_calls");
    for (const [index, call] of (Array.isArray(calls) ? calls : []).entries()) {
      const name = text(field(call, "name"));
      if (name === undefined) continue;
      // Each call's result has the step number of its place after the reply.
      const toolStep = step + 1 + index;
      const toolCall = { name, args: field(call, "args") };
      current.openTools.set(toolStep, toolCall);
      yield* showTool("tool_call", toolStep, toolCall);
    }
    const tokens = ["input_tokens", "cache_read_tokens", "output_tokens"].map((key) =>
      Number(field(record, key) ?? 0),
    );
    yield* closeReply(tokens.reduce((sum, count) => sum + count, 0));
  });

  /** T3's adapter places a message that joined the turn after the reply this ends. */
  let usedTokens = 0;
  const closeReply = (used: number) => {
    if (used > 0) usedTokens = used;
    return emit({ sessionUpdate: "usage_update", used: usedTokens, size: 0 });
  };

  /** Whether an input that is not the turn's first is part of its run. Holds the turn if not yet. */
  const takeSteer = Effect.fnUntraced(function* (
    current: FollowedTurn,
    line: AntigravityLine,
    prompt: string,
  ) {
    const sent = current.sentSteers.indexOf(comparablePrompt(prompt));
    if (sent !== -1) {
      current.sentSteers.splice(sent, 1);
    } else if (!current.joined.delete(line.start)) {
      // The run has to stay open here, or the message would land after the reply to it.
      const now = yield* Clock.currentTimeMillis;
      current.heldSince ??= now;
      if (now - current.heldSince < STEER_HOLD_MS) return false;
    }
    current.heldSince = undefined;
    current.steerDueSince = undefined;
    yield* closeReply(0);
    return true;
  });

  /** Shows what agy wrote since the last poll, up to the end of the turn. */
  const follow = Effect.fnUntraced(function* (current: FollowedTurn) {
    const { lines, end } = yield* read(current.offset);
    if (end > current.offset) current.lastEventAt = yield* Clock.currentTimeMillis;
    for (const line of lines) {
      const { event, record, start } = line;
      if (!current.started) {
        const isOwn =
          current.nativeStart === undefined
            ? event.type === "input" &&
              comparablePrompt(event.text) === comparablePrompt(current.prompt)
            : start === current.nativeStart;
        if (isOwn) current.started = true;
        continue;
      }
      if (event.type === "input") {
        if (!(yield* takeSteer(current, line, event.text))) {
          current.offset = start;
          return;
        }
      } else if (current.steerDueSince !== undefined) {
        // It is already past this turn's reply, so it belongs to the message agy still queues.
        continue;
      } else if (event.type === "reply") {
        yield* showReply(current, record);
        if (event.outcome === "interrupted") {
          return yield* finish(current, { stopReason: "cancelled" });
        }
        if (event.outcome === "final") {
          if (current.sentSteers.length === 0) {
            // A next prompt has its own run.
            return yield* finish(current, { stopReason: "end_turn" });
          }
          current.steerDueSince = yield* Clock.currentTimeMillis;
        }
      } else if (event.type === "result") {
        const step = Number(field(record, "step_index"));
        const call = current.openTools.get(step);
        if (call !== undefined) {
          current.openTools.delete(step);
          yield* showTool("tool_call_update", step, call, record);
        }
      } else if (event.type === "error") {
        current.error = event.text;
      } else if (event.type === "compacted") {
        yield* emit({
          sessionUpdate: "compaction_update",
          compactionId: `step-${Number(field(record, "step_index"))}`,
          status: "completed",
        });
      }
      current.last = event;
    }
    current.offset = end;
  });

  /** Ends the turns whose end agy does not record. */
  const endSilentTurn = Effect.fnUntraced(function* (
    current: FollowedTurn,
    pane: WorkmuxAntigravityPanes.AntigravityPane,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const quietMs = now - current.lastEventAt;
    const { last } = current;
    if (current.canceledAt !== undefined && now - current.canceledAt > CANCEL_TIMEOUT_MS) {
      return yield* finish(current, { stopReason: "cancelled" });
    }
    if (!current.started) {
      if (now - current.since < PROMPT_TIMEOUT_MS || panes.cursor(sessionId)?.inTurn === true) {
        return;
      }
      yield* panes.claimSent(sessionId, current.prompt);
      return yield* finish(
        current,
        // Local commands such as `/usage` answer on the terminal's screen only.
        current.prompt.trimStart().startsWith("/")
          ? { stopReason: "end_turn" }
          : {
              error: `Antigravity did not take the prompt in tmux ${pane.label}. Check the terminal and send it again.`,
            },
      );
    }
    if (current.steerDueSince !== undefined && now - current.steerDueSince > PROMPT_TIMEOUT_MS) {
      return yield* finish(current, { stopReason: "end_turn" });
    }
    if (last?.type === "result" && last.interrupted && quietMs > CANCELED_TOOL_MS) {
      return yield* finish(current, { stopReason: "cancelled" });
    }
    const gaveUp = last?.type === "error" || (last?.type === "reply" && last.outcome === "empty");
    if (gaveUp && !pane.working && quietMs > GAVE_UP_MS) {
      return yield* finish(
        current,
        current.error === undefined ? { stopReason: "end_turn" } : { error: current.error },
      );
    }
    const isWaiting = current.openTools.size > 0 && (yield* antigravity.isWaiting(sessionId));
    if (isWaiting && !current.reportedWaiting) {
      yield* emit({
        sessionUpdate: "notice",
        severity: "warning",
        title: `Antigravity is waiting for your answer in the terminal, in tmux ${pane.label}.`,
      });
    }
    current.reportedWaiting = isWaiting;
  });

  const poll = Effect.gen(function* () {
    for (let polls = 1; ; polls += 1) {
      yield* Effect.sleep(POLL_INTERVAL);
      const checksPane = polls % POLLS_PER_PANE_CHECK === 0;
      // Read before the transcript, so what agy wrote before it quit is still followed.
      const pane = checksPane ? yield* antigravity.find(sessionId) : undefined;
      const current = turn;
      if (current !== undefined) yield* follow(current);
      if (!checksPane || current?.heldSince !== undefined) continue;
      if (pane === undefined) return;
      if (current !== undefined && turn === current) yield* endSilentTurn(current, pane);
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Stopped following a workmux pane", { sessionId, cause }),
    ),
    // The next turn opens a new session, in T3's own agy if the pane's has quit.
    Effect.andThen(
      Effect.suspend(() => {
        gone = true;
        const error = requestError(
          "session/prompt",
          "Antigravity quit in its workmux pane. Send the message again to continue here.",
        );
        const current = turn;
        return (
          current === undefined ? Effect.void : finish(current, { error: error.message })
        ).pipe(Effect.andThen(input.onTermination(error)));
      }),
    ),
  );
  yield* Effect.forkScoped(poll);

  /** After a T3 restart the turn it was following is still in the pane, or has ended there since. */
  const lastPromptWithRun = Effect.fnUntraced(function* () {
    const { lines } = yield* read(0);
    const last = antigravityTurnInputs(sessionId, lines).inputs.findLast(
      ({ event, start }) =>
        event.type === "prompt" &&
        panes.hasRun(sessionId, { uuid: event.uuid, start, text: event.text }),
    );
    return last === undefined ? undefined : { offset: last.start };
  });

  /** Types a prompt into the pane. Fails with what the thread should say when it cannot. */
  const send = Effect.fnUntraced(function* (prompt: string, hasFiles: boolean, isSteer: boolean) {
    const pane = gone ? undefined : yield* antigravity.find(sessionId);
    if (pane === undefined) {
      return yield* requestError(
        "session/prompt",
        "Antigravity just quit in its workmux pane. Send the message again to continue here.",
      );
    }
    if (hasFiles) {
      return yield* requestError(
        "session/prompt",
        "Images and files cannot be sent to an Antigravity session in the terminal. Paste them there instead.",
      );
    }
    // Enter would pick the dialog's first choice, which runs the command it asks about.
    if (yield* antigravity.isWaiting(sessionId)) {
      return yield* requestError(
        "session/prompt",
        `Antigravity is waiting for your answer in tmux ${pane.label}, so this message was not sent. Answer there first.`,
      );
    }
    yield* panes.noteSent(sessionId, prompt);
    yield* panes.send(pane, prompt, { wholePastes: true });
    if (!isSteer) return;
    // agy queues a message until the turn is over. This key sends it into the turn.
    yield* Effect.sleep(SEND_NOW_DELAY);
    yield* panes.press(pane, "M-m");
  });

  const prompt: Runtime["prompt"] = Effect.fn("WorkmuxAntigravitySession.prompt")(
    function* (payload, options) {
      const words = payload.prompt
        .flatMap((block) => (block.type === "text" ? [block.text] : []))
        .join("\n");
      const hasFiles = payload.prompt.some((block) => block.type !== "text");
      const adopted =
        (yield* panes.claimAdoption(sessionId, words)) ??
        (words.startsWith(CONTINUE_PROMPT) ? yield* lastPromptWithRun() : undefined);
      const now = yield* Clock.currentTimeMillis;
      const prompted = yield* Deferred.make<
        EffectAcpSchema.PromptResponse,
        EffectAcpErrors.AcpError
      >();
      const startTurn = (since: number, offset: number) => {
        turn = {
          prompt: words,
          nativeStart: adopted?.offset,
          since,
          prompts: [prompted],
          offset,
          started: false,
          lastEventAt: since,
          last: undefined,
          error: undefined,
          sentSteers: [],
          joined: new Set(),
          heldSince: undefined,
          steerDueSince: undefined,
          canceledAt: undefined,
          reportedWaiting: false,
          openTools: new Map(),
        };
      };
      const following = turn;
      if (adopted !== undefined) {
        if (following === undefined) {
          startTurn(now, adopted.offset);
        } else {
          following.prompts.push(prompted);
          following.joined.add(adopted.offset);
        }
      } else {
        const { size } = yield* fileSystem.stat(transcriptPath);
        const comparable = comparablePrompt(words);
        following?.sentSteers.push(comparable);
        yield* send(words, hasFiles, following !== undefined).pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              const index = following?.sentSteers.indexOf(comparable) ?? -1;
              if (index !== -1) following?.sentSteers.splice(index, 1);
            }),
          ),
        );
        // The turn can have ended while the message was typed. It then has one of its own.
        if (following !== undefined && turn === following) following.prompts.push(prompted);
        else startTurn(now, Number(size));
      }
      if (options?.dispatched !== undefined) yield* Deferred.succeed(options.dispatched, undefined);
      return yield* Deferred.await(prompted);
    },
    Effect.mapError((cause) =>
      cause._tag === "AcpRequestError" ? cause : requestError("session/prompt", cause.message),
    ),
  );

  const cancel: Runtime["cancel"] = Effect.gen(function* () {
    const current = turn;
    const pane = yield* antigravity.find(sessionId);
    if (current === undefined || pane === undefined) return;
    yield* panes.interrupt(pane);
    yield* Effect.sleep(ESCAPE_GAP);
    if (turn === current) yield* panes.interrupt(pane);
    current.canceledAt = yield* Clock.currentTimeMillis;
  }).pipe(Effect.mapError((cause) => requestError("session/cancel", cause.message)));

  const started: AcpSessionRuntime.AcpSessionRuntimeStartResult = {
    sessionId,
    initializeResult: {
      protocolVersion: 1,
      agentInfo: { name: "antigravity-cli", version: PROTOCOL_VERSION_OF_PANE },
      agentCapabilities: { sessionCapabilities: { resume: {} } },
    },
    sessionSetupResult: {},
    modelConfigId: undefined,
    takesPlainPrompts: true,
  };
  const unsupported = (method: string) => () =>
    Effect.fail(
      requestError(method, "Not available while Antigravity has this session open in a terminal."),
    );
  const ignored = () => Effect.void;

  return {
    // Its dialogs, files and terminals are the pane's own.
    handleRequestPermission: ignored,
    handleElicitation: ignored,
    handleMcpConnect: ignored,
    handleMcpMessage: ignored,
    handleMcpDisconnect: ignored,
    handleMcpNotification: ignored,
    handleReadTextFile: ignored,
    handleWriteTextFile: ignored,
    handleCreateTerminal: ignored,
    handleTerminalOutput: ignored,
    handleTerminalWaitForExit: ignored,
    handleTerminalKill: ignored,
    handleTerminalRelease: ignored,
    handleSessionUpdate: (handler) =>
      Effect.sync(() => {
        project = handler;
      }),
    handleElicitationComplete: ignored,
    handleUnknownExtRequest: ignored,
    handleUnknownExtNotification: ignored,
    handleExtRequest: ignored,
    handleExtNotification: ignored,
    initialize: () => Effect.succeed(started.initializeResult),
    start: () => Effect.succeed(started),
    getEvents: () => Stream.never,
    drainEvents: Effect.void,
    // The terminal's agy keeps the model and permission mode it has there.
    getModeState: Effect.undefined,
    getConfigOptions: Effect.succeed([]),
    configOptionChanges: Stream.succeed([]),
    setMode: () => Effect.succeed({}),
    setSessionModel: () => Effect.succeed({}),
    setConfigOption: () => Effect.succeed({ configOptions: [] }),
    setModel: ignored,
    newSession: unsupported("session/new"),
    loadSession: unsupported("session/load"),
    resumeSession: (requested) =>
      requested === sessionId ? Effect.succeed(started) : unsupported("session/resume")(),
    forkSession: unsupported("session/fork"),
    listSessions: unsupported("session/list"),
    closeSession: unsupported("session/close"),
    deleteSession: unsupported("session/delete"),
    listProviders: unsupported("providers/list")(),
    setProvider: unsupported("providers/set"),
    disableProvider: unsupported("providers/disable"),
    logout: unsupported("logout")(),
    prompt,
    cancel,
    request: unsupported("request"),
    notify: ignored,
  } satisfies Runtime;
});

export const layer = Layer.effect(
  AntigravitySessionHost,
  Effect.gen(function* () {
    const panes = yield* WorkmuxPanes.WorkmuxPanes;
    const antigravity = yield* WorkmuxAntigravityPanes.WorkmuxAntigravityPanes;
    const fileSystem = yield* FileSystem.FileSystem;
    // A prompt from the terminal already ran, so its run must not send it to agy again.
    const hasSession = Effect.fnUntraced(function* (sessionId: string) {
      const inPane =
        panes.hasAdoption(sessionId) || (yield* antigravity.find(sessionId)) !== undefined;
      if (!inPane) return false;
      return yield* fileSystem
        .exists(antigravity.transcriptPath(sessionId))
        .pipe(Effect.orElseSucceed(() => false));
    });
    return AntigravitySessionHost.of({
      hasSession,
      attach: Effect.fn("WorkmuxAntigravitySession.attach")(function* ({
        onTermination,
        sessionId,
      }) {
        if (!(yield* hasSession(sessionId))) return undefined;
        const toolCalls = yield* Effect.promise(
          () => import("../provider/acp/AntigravityChildWork.ts"),
        );
        return yield* openPaneRuntime({ sessionId, toolCalls, onTermination }).pipe(
          Effect.provideService(WorkmuxPanes.WorkmuxPanes, panes),
          Effect.provideService(WorkmuxAntigravityPanes.WorkmuxAntigravityPanes, antigravity),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
        );
      }),
    });
  }),
);
