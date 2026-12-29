import type { SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ClaudeAdapterSupport from "../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import { CONTINUE_PROMPT } from "../orchestration-v2/RestartContinuation.ts";
import { resolveClaudeHomePath } from "../provider/Drivers/ClaudeHome.ts";
import {
  claudeTurnInputs,
  comparablePrompt,
  readClaudeTranscriptEvents,
  type ClaudeTranscriptEvent,
} from "./ClaudeTranscript.ts";
import * as WorkmuxPanes from "./WorkmuxPanes.ts";

const POLL_INTERVAL = "250 millis";
const POLLS_PER_PANE_CHECK = 4;
/** How long a message typed into the running turn waits for the bridge to add it to the T3 run. */
const STEER_HOLD_MS = 10_000;
/** A prompt Claude took appears in its transcript at once; a local command never does. */
const PROMPT_TIMEOUT_MS = 15_000;
/** Claude Code versions without a turn-end line still report the session idle. */
const QUIET_IDLE_MS = 5_000;

const EMPTY_USAGE = {
  input_tokens: 0,
  output_tokens: 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
};

const promptText = (message: SDKUserMessage): string => {
  const { content } = message.message;
  return typeof content === "string"
    ? content
    : content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
};

const hasFiles = (message: SDKUserMessage) =>
  typeof message.message.content !== "string" &&
  message.message.content.some((block) => block.type !== "text");

interface FollowedTurn {
  readonly prompt: string;
  /** Set when the prompt was already in the transcript; a sent one is matched by its text. */
  readonly nativeUuid: string | undefined;
  readonly since: number;
  offset: number;
  started: boolean;
  lastEventAt: number;
  reply: Extract<ClaudeTranscriptEvent, { readonly type: "frame" }> | undefined;
  reportedWaiting: boolean;
  /** Messages T3 added to this turn that the transcript has not shown yet. */
  readonly steers: Array<string>;
  heldSince: number | undefined;
}

const frame = (fields: Record<string, unknown>) => fields as unknown as SDKMessage;

/**
 * Follows the Claude session of a workmux pane as if T3 ran it: prompts are typed into the pane,
 * and what Claude writes to its transcript comes back as SDK messages. The process belongs to the
 * terminal, so closing the query only stops following it.
 */
const openPaneQuery = Effect.fn("WorkmuxClaudeQuery.openPaneQuery")(function* (input: {
  readonly sessionId: string;
  readonly configDir: string;
  readonly transcriptPath: string;
  readonly model: string;
  readonly permissionMode: string;
  readonly scope: Scope.Scope;
}) {
  const panes = yield* WorkmuxPanes.WorkmuxPanes;
  const fileSystem = yield* FileSystem.FileSystem;
  const random = yield* SecureRandom.SecureRandom;
  const { sessionId } = input;
  const messages = yield* Queue.unbounded<SDKMessage, Cause.Done>();
  let turn: FollowedTurn | undefined;
  let closed = false;

  const failure = (method: string) => (cause: unknown) =>
    new ClaudeAdapterSupport.ClaudeAgentSdkQueryRunnerError({ method, cause });
  const unsupported = (method: string) =>
    Effect.fail(failure(method)(new Error("Not available while Claude runs in a workmux pane.")));
  const findPane = panes.find({ configDir: input.configDir, sessionId });
  const emit = Effect.fnUntraced(function* (fields: Record<string, unknown>) {
    yield* Queue.offer(
      messages,
      frame({ uuid: yield* random.uuidV4(), session_id: sessionId, ...fields }),
    );
  });

  const finish = Effect.fnUntraced(function* (
    end:
      | { readonly type: "completed" | "interrupted" }
      | { readonly type: "failed"; readonly error: string },
  ) {
    const reply = turn?.reply;
    turn = undefined;
    const failed = end.type === "failed" || reply?.failed === true;
    yield* emit({
      type: "result",
      subtype: end.type === "completed" ? "success" : "error_during_execution",
      is_error: end.type !== "interrupted" && failed,
      duration_ms: 0,
      duration_api_ms: 0,
      num_turns: 1,
      result: reply?.text ?? "",
      errors: end.type === "failed" ? [end.error] : [],
      stop_reason: null,
      total_cost_usd: 0,
      usage: reply?.usage ?? EMPTY_USAGE,
      modelUsage: {},
      permission_denials: [],
      terminal_reason: end.type === "interrupted" ? "aborted_streaming" : "completed",
    });
  });

  const start = Effect.fnUntraced(function* (current: FollowedTurn) {
    current.started = true;
    yield* emit({
      type: "system",
      subtype: "init",
      model: input.model,
      permissionMode: input.permissionMode,
      tools: [],
      mcp_servers: [],
      slash_commands: [],
    });
  });

  const isOwnPrompt = (
    current: FollowedTurn,
    event: Extract<ClaudeTranscriptEvent, { readonly type: "prompt" | "steer" }>,
  ) =>
    current.nativeUuid === undefined
      ? comparablePrompt(event.text) === comparablePrompt(current.prompt)
      : event.uuid === current.nativeUuid;

  /** Reads what Claude wrote since the last poll. Returns whether the turn is still open. */
  const follow = Effect.fnUntraced(function* (current: FollowedTurn) {
    const { lines, end } = yield* readClaudeTranscriptEvents(
      input.transcriptPath,
      current.offset,
    ).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));
    if (end > current.offset) current.lastEventAt = yield* Clock.currentTimeMillis;
    current.offset = end;
    for (const { event, start: lineStart } of lines) {
      if (!current.started) {
        if ((event.type === "prompt" || event.type === "steer") && isOwnPrompt(current, event)) {
          yield* start(current);
        }
        continue;
      }
      if (event.type === "steer") {
        if (!event.human || event.text === "") continue;
        const known = current.steers.indexOf(comparablePrompt(event.text));
        if (known !== -1) {
          current.steers.splice(known, 1);
          current.heldSince = undefined;
          continue;
        }
        // The run has to stay open here, or the message would land after the reply to it.
        const now = yield* Clock.currentTimeMillis;
        current.heldSince ??= now;
        if (now - current.heldSince < STEER_HOLD_MS) {
          current.offset = lineStart;
          return true;
        }
        current.heldSince = undefined;
      } else if (event.type === "frame") {
        if (event.role === "assistant") current.reply = event;
        yield* Queue.offer(messages, event.message);
      } else if (event.type === "interrupted") {
        yield* finish({ type: "interrupted" });
        return false;
      } else if (event.type === "turn_ended" || !event.tentative) {
        // A next prompt also ends this turn; the bridge starts that prompt's own run.
        yield* finish({ type: "completed" });
        return false;
      }
    }
    return true;
  });

  const reportWaiting = Effect.fnUntraced(function* (
    current: FollowedTurn,
    pane: WorkmuxPanes.WorkmuxPane,
  ) {
    if (pane.status !== "waiting") {
      current.reportedWaiting = false;
      return;
    }
    if (current.reportedWaiting) return;
    current.reportedWaiting = true;
    yield* emit({
      type: "system",
      subtype: "informational",
      level: "warning",
      content: `Claude is waiting for your answer in the terminal, in tmux ${pane.label}.`,
    });
  });

  const poll = Effect.gen(function* () {
    for (let polls = 1; !closed; polls += 1) {
      yield* Effect.sleep(POLL_INTERVAL);
      const checksPane = polls % POLLS_PER_PANE_CHECK === 0;
      // Read before the transcript, so what Claude wrote before it quit is still followed.
      const pane = checksPane ? yield* findPane : undefined;
      const current = turn;
      if (current !== undefined && (!(yield* follow(current)) || turn !== current)) continue;
      if (!checksPane || current?.heldSince !== undefined) continue;
      if (pane === undefined) return;
      if (current === undefined) continue;
      const now = yield* Clock.currentTimeMillis;
      if (current.started) {
        yield* reportWaiting(current, pane);
        if (pane.status === "idle" && now - current.lastEventAt > QUIET_IDLE_MS) {
          yield* finish({ type: "completed" });
        }
      } else if (now - current.since > PROMPT_TIMEOUT_MS && pane.status !== "busy") {
        yield* panes.claimSent(sessionId, current.prompt);
        yield* start(current);
        yield* finish(
          // Local commands such as `/cost` answer on the terminal's screen only.
          current.prompt.trimStart().startsWith("/")
            ? { type: "completed" }
            : {
                type: "failed",
                error: `Claude did not take the prompt in tmux ${pane.label}. Check the terminal and send it again.`,
              },
        );
      }
    }
  }).pipe(
    // An unreadable transcript ends the query, and the next turn opens a new one.
    Effect.catchCause((cause) =>
      Effect.logWarning("Stopped following a workmux pane", { sessionId, cause }),
    ),
    Effect.ensuring(Queue.end(messages)),
  );
  yield* poll.pipe(Effect.forkIn(input.scope));

  /** After a T3 restart the turn it was following is still in the pane, or has ended there since. */
  const lastPromptWithRun = Effect.fnUntraced(function* () {
    const { lines } = yield* readClaudeTranscriptEvents(input.transcriptPath, 0).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.mapError(failure("offer")),
    );
    const last = claudeTurnInputs(lines).inputs.findLast(
      ({ event, start: lineStart }) =>
        event.type === "prompt" &&
        panes.hasRun(sessionId, { uuid: event.uuid, start: lineStart, text: event.text }),
    );
    return last === undefined ? undefined : { uuid: last.event.uuid, offset: last.start };
  });

  const offer: ClaudeAdapterSupport.ClaudeAgentSdkQuerySession["offer"] = Effect.fn(
    "WorkmuxClaudeQuery.offer",
  )(function* (message, onQueued) {
    const prompt = promptText(message);
    const adopted =
      (yield* panes.claimAdoption(sessionId, prompt)) ??
      (prompt.startsWith(CONTINUE_PROMPT) ? yield* lastPromptWithRun() : undefined);
    const following = turn;
    if (adopted !== undefined && following !== undefined) {
      following.steers.push(comparablePrompt(prompt));
      return onQueued?.();
    }
    const now = yield* Clock.currentTimeMillis;
    const next: FollowedTurn = {
      prompt,
      nativeUuid: adopted?.uuid,
      since: now,
      offset:
        adopted?.offset ??
        Number(
          (yield* fileSystem.stat(input.transcriptPath).pipe(Effect.mapError(failure("offer"))))
            .size,
        ),
      started: false,
      lastEventAt: now,
      reply: undefined,
      reportedWaiting: false,
      steers: [],
      heldSince: undefined,
    };
    if (adopted === undefined) {
      const pane = yield* findPane;
      const refusal =
        pane === undefined
          ? "Claude just quit in its workmux pane. Send the message again to continue here."
          : hasFiles(message)
            ? "Images and PDFs cannot be sent to a Claude session in the terminal. Paste them there instead."
            : pane.status === "waiting"
              ? `Claude is waiting for your answer in tmux ${pane.label}, so this message was not sent. Answer there first.`
              : undefined;
      if (pane === undefined || refusal !== undefined) {
        if (following !== undefined) return yield* failure("offer")(new Error(refusal));
        onQueued?.();
        yield* start(next);
        yield* finish({ type: "failed", error: refusal ?? "" });
        // The next turn opens a Claude of T3's own.
        if (pane === undefined) yield* Queue.end(messages);
        return;
      }
      following?.steers.push(comparablePrompt(prompt));
      yield* panes.noteSent(sessionId, prompt);
      yield* panes.send(pane, prompt).pipe(Effect.mapError(failure("offer")));
    }
    onQueued?.();
    // A steer joins the turn being followed.
    if (following === undefined) turn = next;
  });

  return {
    messages: Stream.fromQueue(messages),
    offer,
    interrupt: Effect.gen(function* () {
      const pane = yield* findPane;
      if (pane !== undefined && turn !== undefined) {
        yield* panes.interrupt(pane).pipe(Effect.mapError(failure("interrupt")));
      }
    }),
    close: Effect.suspend(() => {
      closed = true;
      return Queue.end(messages).pipe(Effect.asVoid);
    }),
    // The terminal's Claude keeps the model, permissions and name it has there.
    setModel: () => Effect.void,
    applyFlagSettings: () => Effect.void,
    setPermissionMode: () => Effect.void,
    renameSession: () => Effect.void,
    stopTask: () => unsupported("stopTask"),
    backgroundTasks: () => Effect.succeed(false),
    mcpServerStatus: Effect.succeed([]),
    readMcpResource: () => unsupported("readMcpResource"),
    mcpAuthenticate: () => unsupported("mcpAuthenticate"),
    mcpSubmitOAuthCallbackUrl: () => unsupported("mcpSubmitOAuthCallbackUrl"),
    reconnectMcpServer: () => unsupported("reconnectMcpServer"),
    callMcpTool: () => unsupported("callMcpTool"),
    listPermissionRules: Effect.succeed([]),
    claimBackgroundCompaction: Effect.succeed(false),
    hasListeningServer: Effect.succeed(false),
  } satisfies ClaudeAdapterSupport.ClaudeAgentSdkQuerySession;
});

/**
 * Resuming a session starts a second Claude on it, which would write to the same transcript as the
 * one in the pane. This is the one place T3 opens Claude, so here a live pane always wins.
 */
export const layer = Layer.effect(
  ClaudeAdapterSupport.ClaudeAgentSdkQueryRunner,
  Effect.gen(function* () {
    const runner = yield* ClaudeAdapterSupport.ClaudeAgentSdkQueryRunner;
    const panes = yield* WorkmuxPanes.WorkmuxPanes;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const random = yield* SecureRandom.SecureRandom;
    const scope = yield* Effect.scope;

    const open: typeof runner.open = Effect.fnUntraced(function* (input) {
      const sessionId = input.options.resume;
      const configDir = yield* resolveClaudeHomePath({ homePath: "" }, input.options.env).pipe(
        Effect.provideService(Path.Path, path),
      );
      if (sessionId !== undefined && input.untracked !== true) {
        // A prompt from the terminal already ran, so its run must not send it to Claude again.
        const inPane =
          panes.hasAdoption(sessionId) ||
          (yield* panes.find({ configDir, sessionId })) !== undefined;
        const transcriptPath = inPane
          ? yield* panes.transcriptPath({ configDir, sessionId })
          : undefined;
        if (transcriptPath !== undefined) {
          return yield* openPaneQuery({
            sessionId,
            configDir,
            transcriptPath,
            model: input.options.model,
            permissionMode: input.options.permissionMode,
            scope,
          }).pipe(
            Effect.provideService(WorkmuxPanes.WorkmuxPanes, panes),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(SecureRandom.SecureRandom, random),
          );
        }
      }
      const session = yield* runner.open(input);
      const ownSessionId = sessionId ?? input.options.sessionId;
      if (ownSessionId === undefined || input.untracked === true) return session;
      let busy = false;
      const untrack = panes.trackOwnProcess(
        ownSessionId,
        Effect.suspend(() => (busy ? Effect.void : session.close.pipe(Effect.ignore))),
      );
      return {
        ...session,
        offer: (message, onQueued) =>
          Effect.suspend(() => {
            busy = true;
            return session.offer(message, onQueued);
          }),
        messages: session.messages.pipe(
          Stream.tap((message) =>
            Effect.sync(() => {
              if (message.type === "result") busy = false;
              else if (message.type === "system" && message.subtype === "init") busy = true;
            }),
          ),
          Stream.ensuring(Effect.sync(untrack)),
        ),
      };
    });
    return ClaudeAdapterSupport.ClaudeAgentSdkQueryRunner.of({ ...runner, open });
  }),
);
