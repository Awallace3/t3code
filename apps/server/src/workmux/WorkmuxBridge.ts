import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { resolveProviderInstanceEnabled } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { isActiveRun } from "../orchestration-v2/CommandPolicy.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { field, text } from "../orchestration-v2/unknownField.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as AgentSessionImporter from "../project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "../project/AgentSessionScanner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  antigravityMessages,
  antigravityTurnInputs,
  readAntigravityTranscript,
} from "./AntigravityTranscript.ts";
import {
  claudeTurnInputs,
  parseClaudeTranscriptLine,
  readTranscriptLines,
  readClaudeTranscriptEvents,
  type ClaudeTranscriptLine,
} from "./ClaudeTranscript.ts";
import { piTurnInputs } from "./PiSession.ts";
import * as WorkmuxAntigravityPanes from "./WorkmuxAntigravityPanes.ts";
import * as WorkmuxPanes from "./WorkmuxPanes.ts";
import * as WorkmuxPiPanes from "./WorkmuxPiPanes.ts";

const POLL_INTERVAL = "2 seconds";
/** An idle pane whose last turn has no end was quit or crashed in that turn. */
const ABANDONED_TURN_MS = 30_000;
/** The lines the importer reads: messages, titles and compactions. */
const HISTORY_LINE = /"type":"(?:user|assistant|attachment|custom-title|ai-title|system)"/;

type Driver = "claudeAgent" | "pi" | "antigravity";
const ANTIGRAVITY = "antigravity";

interface PaneSession {
  readonly driver: Driver;
  readonly providerInstanceId: ProviderInstanceId;
  readonly sessionId: string;
  /** What `WorkmuxPanes` and T3's provider threads know the session by. */
  readonly nativeId: string;
  readonly cwd: string;
  readonly filePath: string;
}

/** An input in the terminal, wherever the agent records it. */
interface Input {
  readonly event: {
    readonly type: "prompt" | "steer";
    readonly uuid: string;
    readonly text: string;
    readonly human: boolean;
  };
  readonly start: number;
  readonly end: number;
}

/** A session read from its start, for the thread's first import. */
interface SessionHistory {
  readonly inputs: ReadonlyArray<Input>;
  /** The turn that still runs, which gets a run instead of a place in the history. */
  readonly running: Input | undefined;
  readonly end: number;
  readonly threadBefore: (
    end: number,
    lastActiveAtMs: number,
  ) => Partial<AgentSessionScanner.AgentSessionThread> | null;
}

/** What one read of a transcript found after the cursor. */
interface NewInputs {
  readonly inputs: ReadonlyArray<Input>;
  readonly inTurn: boolean;
  readonly undecidedAt: number | undefined;
  readonly end: number;
}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const BRIDGED_MESSAGE_PREFIX = "message:workmux:";
const bridgedMessageId = (uuid: string) => MessageId.make(`${BRIDGED_MESSAGE_PREFIX}${uuid}`);

const importedThreadId = (session: PaneSession) =>
  AgentSessionImporter.importedSessionThreadId({
    providerInstanceId: session.providerInstanceId,
    providerSessionId: session.sessionId,
  });

/**
 * Shows the agent sessions of workmux panes as threads. It only starts runs for what was typed in
 * the terminal; `WorkmuxClaudeQuery`, `WorkmuxPiConnection` and `WorkmuxAntigravitySession` follow
 * the pane for those and for prompts sent from T3.
 */
const make = Effect.gen(function* () {
  const panes = yield* WorkmuxPanes.WorkmuxPanes;
  const piPanes = yield* WorkmuxPiPanes.WorkmuxPiPanes;
  const antigravityPanes = yield* WorkmuxAntigravityPanes.WorkmuxAntigravityPanes;
  const settings = yield* ServerSettings.ServerSettingsService;
  const scanner = yield* AgentSessionScanner.AgentSessionScanner;
  const importer = yield* AgentSessionImporter.AgentSessionImporter;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const transcriptPaths = new Map<string, string>();
  let openAntigravities = new Set<string>();
  /** Failures to log once: each repeats every poll until something about the session changes. */
  const reported = new Set<string>();

  const reportOnce = (sessionId: string, message: string, details: Record<string, unknown>) =>
    Effect.suspend(() => {
      const key = `${sessionId}:${message}`;
      if (reported.has(key)) return Effect.void;
      reported.add(key);
      return Effect.logWarning(message, { sessionId, ...details });
    });

  const reportFailure = (sessionId: string) =>
    Effect.catchCause((cause) => reportOnce(sessionId, "Could not sync a workmux pane", { cause }));

  /** The checkout `directory` is the top of, and its repository's main one. */
  const findCheckout = Effect.fn("WorkmuxBridge.findCheckout")(function* (directory: string) {
    const result = yield* processRunner.run({
      command: "git",
      args: ["-C", directory, "worktree", "list", "--porcelain"],
      timeout: "5 seconds",
    });
    if (result.code !== 0) return undefined;
    const checkouts = result.stdout.split("\n\n").flatMap((block) => {
      const checkoutPath = /^worktree (.+)$/m.exec(block)?.[1];
      return checkoutPath === undefined || /^bare$/m.test(block)
        ? []
        : [
            {
              path: checkoutPath,
              branch: /^branch refs\/heads\/(.+)$/m.exec(block)?.[1] ?? null,
            },
          ];
    });
    const main = checkouts[0];
    const own = checkouts.find((checkout) => checkout.path === directory);
    return { root: main?.path, own, isLinked: own !== undefined && own !== main };
  });

  /** Agents resume a session only from the directory it started in, so the thread has to use it. */
  const resolveWorkspace = Effect.fn("WorkmuxBridge.resolveWorkspace")(function* (
    directory: string,
  ) {
    const existing = yield* projects.getByWorkspaceRoot(directory);
    if (Option.isSome(existing)) return { project: existing.value, worktree: null };
    const checkout = yield* findCheckout(directory);
    // Outside a repository, only a project the user added themselves gets threads.
    if (checkout === undefined) return undefined;
    const worktree = checkout.isLinked ? (checkout.own ?? null) : null;
    const root = worktree === null ? directory : (checkout.root ?? directory);
    const rootProject = yield* projects.getByWorkspaceRoot(root);
    const project: Project = Option.isSome(rootProject)
      ? rootProject.value
      : yield* projects.create({
          commandId: CommandId.make(yield* randomUuidV4),
          projectId: ProjectId.make(yield* randomUuidV4),
          title: path.basename(root),
          workspaceRoot: root,
        });
    return { project, worktree };
  });

  /** A thread T3 started itself can be resumed in a pane, and keeps its own id. */
  const findThread = Effect.fnUntraced(function* (session: PaneSession) {
    const own = yield* threads.getThreadShell(importedThreadId(session));
    if (own !== null) return own;
    const owners = yield* sql<{ readonly threadId: string }>`
      SELECT thread_id AS "threadId"
      FROM orchestration_v2_projection_provider_threads
      WHERE driver = ${session.driver}
        AND provider_instance_id = ${session.providerInstanceId}
        AND thread_id IS NOT NULL
        AND (
          CASE
            WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
          END
        ) = ${session.nativeId}
      LIMIT 1
    `;
    const owner = owners[0];
    return owner === undefined
      ? null
      : yield* threads.getThreadShell(ThreadId.make(owner.threadId));
  });

  // Imports arrive settled, and this thread is in use.
  const unsettle = Effect.fnUntraced(function* (threadId: ThreadId) {
    yield* threads.dispatch({
      type: "thread.unsettle",
      commandId: CommandId.make(yield* randomUuidV4),
      threadId,
      reason: "user",
    });
  });

  /** Creates the session's thread from its finished turns. A turn still running starts a run next. */
  const importHistory = Effect.fn("WorkmuxBridge.importHistory")(function* (
    session: PaneSession,
    history: SessionHistory,
  ) {
    const { driver, filePath, nativeId, providerInstanceId, sessionId } = session;
    const historyEnd = history.running?.start ?? history.end;
    const first = history.inputs.find(({ event }) => event.type === "prompt" && event.human);
    if (first === undefined) return;
    const workspace = yield* resolveWorkspace(session.cwd);
    if (workspace === undefined) {
      yield* reportOnce(nativeId, "A workmux pane runs outside any project or repository", {
        cwd: session.cwd,
      });
      return;
    }
    // Pi writes the file with its first reply.
    const stats = yield* fileSystem.stat(filePath).pipe(Effect.option);
    const mtime = Option.flatMap(stats, (info) => info.mtime);
    const updatedAt = Option.match(mtime, {
      onNone: () => DateTime.nowUnsafe(),
      onSome: (date) => DateTime.makeUnsafe(date),
    });
    const parsed = history.threadBefore(historyEnd, DateTime.toEpochMillis(updatedAt));
    yield* importer.importSession({
      project: workspace.project,
      session: {
        thread: {
          source: driver,
          providerInstanceId,
          title: first.event.text.split("\n", 1)[0]?.slice(0, 100) ?? "",
          model: null,
          contextTokens: null,
          createdAt: DateTime.formatIso(updatedAt),
          updatedAt: DateTime.formatIso(updatedAt),
          messages: [],
          omittedMessageCount: 0,
          ...parsed,
          // A forked session's first lines still name the session it was forked from.
          providerSessionId: sessionId,
        },
        source: {
          provider: driver,
          providerInstanceId,
          providerSessionId: sessionId,
          filePath,
          size: Option.match(stats, { onNone: () => 0, onSome: ({ size }) => Number(size) }),
          mtimeMs: Option.match(mtime, { onNone: () => null, onSome: (date) => date.getTime() }),
          device: Option.match(stats, { onNone: () => 0, onSome: ({ dev }) => Number(dev) }),
          inode: Option.match(
            Option.flatMap(stats, ({ ino }) => ino),
            { onNone: () => null, onSome: String },
          ),
          birthtimeMs: Option.match(
            Option.flatMap(stats, ({ birthtime }) => birthtime),
            { onNone: () => null, onSome: (date) => date.getTime() },
          ),
        },
        worktree: workspace.worktree,
      },
    });
    const thread = yield* findThread(session);
    if (thread === null) return;
    yield* unsettle(thread.id);
    yield* panes.setCursor(nativeId, { offset: historyEnd, inTurn: false });
  });

  /** Claude's and Pi's history, read the way project import does. */
  const parseHistory =
    (
      driver: Exclude<Driver, "antigravity">,
      session: PaneSession,
      linesBefore: (end: number) => Array<string>,
    ): SessionHistory["threadBefore"] =>
    (end, lastActiveAtMs) =>
      AgentSessionScanner.parseAgentSessionTranscript(
        {
          source: driver,
          providerInstanceId: session.providerInstanceId,
          fallbackSessionId: session.sessionId,
          lastActiveAtMs,
          contents: "",
        },
        linesBefore(end),
      );

  const importClaude = Effect.fn("WorkmuxBridge.importClaude")(function* (
    session: PaneSession,
    status: string,
  ) {
    const existing = yield* findThread(session);
    if (existing !== null && existing.id !== importedThreadId(session)) {
      // Every terminal turn of a thread T3 started is one it has not shown.
      yield* unsettle(existing.id);
      yield* panes.setCursor(session.nativeId, { offset: 0, inTurn: false });
      return;
    }
    const lines: Array<ClaudeTranscriptLine> = [];
    const history: Array<{ readonly line: string; readonly start: number }> = [];
    const end = yield* readTranscriptLines(session.filePath, 0, (line, start, lineEnd) => {
      const event = parseClaudeTranscriptLine(line);
      if (event !== null) lines.push({ event, start, end: lineEnd });
      if (HISTORY_LINE.test(line)) history.push({ line, start });
    });
    const { inputs, inTurn, undecidedAt } = claudeTurnInputs(lines);
    const { mtime } = yield* fileSystem.stat(session.filePath);
    const quietMs = Option.match(mtime, {
      onNone: () => 0,
      onSome: (date) => DateTime.toEpochMillis(DateTime.nowUnsafe()) - date.getTime(),
    });
    yield* importHistory(session, {
      inputs,
      // Claude reports a new turn a moment after it starts, so an idle pane can have just begun one.
      running:
        inTurn && (status !== "idle" || quietMs < ABANDONED_TURN_MS)
          ? inputs.findLast(({ event }) => event.type === "prompt")
          : undefined,
      end: undecidedAt ?? end,
      threadBefore: parseHistory("claudeAgent", session, (before) =>
        history.filter(({ start }) => start < before).map(({ line }) => line),
      ),
    });
  });

  const importPi = Effect.fn("WorkmuxBridge.importPi")(function* (
    session: PaneSession,
    pane: WorkmuxPiPanes.PiPane,
  ) {
    const { entries, state } = yield* piPanes.entriesFrom(pane, 0);
    const thread = yield* findThread(session);
    if (thread?.latestRunCompletedAt) {
      // Pi's file does not say who ran a turn, but T3's own runs ended before the terminal's began.
      const lastRunAt = DateTime.toEpochMillis(thread.latestRunCompletedAt);
      const unseen = entries.findIndex(
        (entry) => Date.parse(text(field(entry, "timestamp")) ?? "") > lastRunAt,
      );
      yield* unsettle(thread.id);
      yield* panes.setCursor(session.nativeId, {
        offset: unseen === -1 ? entries.length : unseen,
        inTurn: false,
      });
      return;
    }
    const { inputs, undecidedAt } = piTurnInputs(session.sessionId, entries, 0);
    const header = { type: "session", version: 3, id: session.sessionId, cwd: session.cwd };
    yield* importHistory(session, {
      inputs,
      running: state.isStreaming
        ? inputs.findLast(({ event }) => event.type === "prompt")
        : undefined,
      end: undecidedAt ?? entries.length,
      threadBefore: parseHistory("pi", session, (before) =>
        [header, ...entries.slice(0, before)].map((entry) => encodeJson(entry)),
      ),
    });
  });

  const importAntigravity = Effect.fn("WorkmuxBridge.importAntigravity")(function* (
    session: PaneSession,
    pane: WorkmuxAntigravityPanes.AntigravityPane,
  ) {
    const { lines, end } = yield* readAntigravityTranscript(session.filePath, 0);
    const { inputs, inTurn, undecidedAt } = antigravityTurnInputs(session.sessionId, lines);
    yield* importHistory(session, {
      inputs,
      running:
        inTurn && pane.working
          ? inputs.findLast(({ event }) => event.type === "prompt")
          : undefined,
      end: undecidedAt ?? end,
      threadBefore: (before, lastActiveAtMs) => {
        const fallback = DateTime.formatIso(DateTime.makeUnsafe(lastActiveAtMs));
        const all = antigravityMessages(lines, before).map((message) => ({
          ...message,
          createdAt: message.createdAt ?? fallback,
        }));
        const [first] = all;
        if (first === undefined) return null;
        const messages =
          all.length <= AgentSessionScanner.MAX_IMPORTED_MESSAGES
            ? all
            : [first, ...all.slice(1 - AgentSessionScanner.MAX_IMPORTED_MESSAGES)];
        return {
          createdAt: first.createdAt,
          messages,
          omittedMessageCount: all.length - messages.length,
        };
      },
    });
  });

  const heldAdoptions = new Set<string>();
  const hasNextAdoption = (sessionId: string) =>
    panes
      .pendingAdoptions()
      .some((adopted) => adopted.sessionId === sessionId && !heldAdoptions.has(adopted.uuid));

  /** Starts or steers a run for one input. False when it has to wait for a later poll. */
  const bridgeInput = Effect.fn("WorkmuxBridge.bridgeInput")(function* (
    session: PaneSession,
    { event, start }: Input,
  ) {
    const sessionId = session.nativeId;
    if (event.text === "" || (event.type === "steer" && !event.human)) return true;
    if (yield* panes.claimSent(sessionId, event.text)) return true;
    const thread: OrchestrationV2ThreadShell | null = yield* findThread(session);
    if (thread === null) return false;
    const isSteer = event.type === "steer" && thread.activeRunId !== null;
    // The query holds the turn open at this message until its run can take it.
    if (
      event.type === "steer" &&
      (hasNextAdoption(sessionId) || (isSteer && thread.activityRunStatus !== "running"))
    ) {
      return false;
    }
    yield* panes.offerAdoption(sessionId, {
      threadId: thread.id,
      prompt: event.text,
      uuid: event.uuid,
      offset: start,
    });
    const summary = /<summary>([^<]+)<\/summary>/.exec(event.text)?.[1]?.trim();
    yield* threads.dispatch({
      type: "message.dispatch",
      // Named by the prompt, so a poll that repeats after a crash changes nothing.
      commandId: CommandId.make(`workmux:${event.uuid}`),
      messageId: bridgedMessageId(event.uuid),
      threadId: thread.id,
      text: event.text,
      attachments: [],
      createdBy: event.human ? "user" : "agent",
      creationSource: "server",
      dispatchMode:
        isSteer && thread.activeRunId !== null
          ? { type: "steer_active", targetRunId: thread.activeRunId }
          : { type: "queue_after_active" },
      ...(event.human
        ? {}
        : {
            notification: {
              source: { kind: "background_task" as const },
              outcome: "updated" as const,
              summary: summary || "Background work finished",
            },
          }),
    });
    return true;
  });

  /**
   * T3 holds the queue after a turn that failed or was stopped, but a prompt from the terminal has
   * run already. Starting it releases the whole queue, so messages the user queued in T3 keep it.
   */
  const releaseHeldAdoption = Effect.fnUntraced(function* (
    uuid: string,
    run: OrchestrationV2Run,
    runs: ReadonlyArray<OrchestrationV2Run>,
  ) {
    heldAdoptions.add(uuid);
    const isBridged = ({ userMessageId }: OrchestrationV2Run) =>
      userMessageId.startsWith(BRIDGED_MESSAGE_PREFIX);
    if (runs.some(isActiveRun)) return;
    if (!runs.every((other) => other.status !== "queued" || isBridged(other))) return;
    yield* threads
      .dispatch({
        type: "queued-run.start",
        commandId: CommandId.make(`workmux:release:${uuid}`),
        threadId: run.threadId,
        runId: run.id,
      })
      .pipe(Effect.ignore);
  });

  /** A run can end before it reaches its prompt, such as a queued one the user removes. */
  const dropAbandonedAdoptions = Effect.fnUntraced(function* () {
    for (const { offset, sessionId, threadId, uuid } of panes.pendingAdoptions()) {
      const records = yield* threads.getThreadRecords(threadId, ["runs"]).pipe(Effect.option);
      const runs = Option.isSome(records) ? records.value.runs : [];
      const own = runs.find((run) => run.userMessageId === bridgedMessageId(uuid));
      // One that joined another run has none of its own.
      const isPending =
        own === undefined ? runs.some(isActiveRun) : own.status === "queued" || isActiveRun(own);
      heldAdoptions.delete(uuid);
      if (own?.status === "queued" && own.queueHeld === true) {
        yield* releaseHeldAdoption(uuid, own, runs);
      }
      if (isPending) continue;
      yield* panes.dropAdoption(sessionId, uuid);
      // A crash right after the offer leaves a prompt T3 never got, which the next poll sends again.
      const sent = yield* threads.getThreadRecords(threadId, ["messages"]).pipe(
        Effect.map(({ messages }) => messages.some(({ id }) => id === bridgedMessageId(uuid))),
        Effect.orElseSucceed(() => true),
      );
      const cursor = panes.cursor(sessionId);
      if (sent && cursor !== undefined && cursor.offset <= offset) {
        yield* panes.setCursor(sessionId, { offset: offset + 1, inTurn: true });
      }
    }
  });

  /** The thread a session's prompts go to, unless the user put it away. */
  const openThread = Effect.fnUntraced(function* (session: PaneSession) {
    const thread = yield* findThread(session);
    return thread === null || thread.archivedAt !== null ? undefined : thread;
  });

  const takeInputs = Effect.fnUntraced(function* (
    session: PaneSession,
    { end, inputs, inTurn, undecidedAt }: NewInputs,
  ) {
    const { nativeId } = session;
    for (const input of inputs) {
      if (yield* bridgeInput(session, input)) {
        yield* panes.setCursor(nativeId, { offset: input.end, inTurn: true });
        continue;
      }
      yield* panes.setCursor(nativeId, {
        offset: input.start,
        inTurn: input.event.type === "steer",
      });
      return;
    }
    yield* panes.setCursor(nativeId, { offset: undecidedAt ?? end, inTurn });
  });

  const syncClaude = Effect.fnUntraced(function* (session: PaneSession, status: string) {
    const { nativeId, filePath } = session;
    // Two Claude processes would write to one transcript.
    if (!(yield* panes.releaseOwnProcess(nativeId))) return;
    if (panes.cursor(nativeId) === undefined) yield* importClaude(session, status);
    const cursor = panes.cursor(nativeId);
    if (cursor === undefined) return;
    if (Number((yield* fileSystem.stat(filePath)).size) <= cursor.offset) return;
    const { lines, end } = yield* readClaudeTranscriptEvents(filePath, cursor.offset);
    const found = claudeTurnInputs(lines, cursor.inTurn);
    if (found.inputs.length > 0 && (yield* openThread(session)) === undefined) return;
    yield* takeInputs(session, { ...found, end });
  });

  /** T3's own agy cannot open the terminal's sessions, so it goes on in a new one after agy quits. */
  const isStillInPane = Effect.fnUntraced(function* (
    session: PaneSession,
    thread: OrchestrationV2ThreadShell,
  ) {
    const { providerThreads } = yield* threads.getThreadRecords(thread.id, ["providerThreads"]);
    const active = providerThreads.find(({ id }) => id === thread.activeProviderThreadId);
    if (active?.nativeThreadRef?.nativeId === session.nativeId) {
      // T3 gives a session up when it cannot open it, but the terminal has it open again.
      if (active.status === "error") {
        const occurredAt = yield* DateTime.now;
        yield* eventSink.writeIfProviderThreadUnchanged({
          expected: active,
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId: thread.id }),
              type: "provider-thread.updated",
              threadId: thread.id,
              driver: active.driver,
              providerInstanceId: active.providerInstanceId,
              occurredAt,
              payload: { ...active, status: "idle", updatedAt: occurredAt },
            },
          ],
        });
      }
      return true;
    }
    yield* reportOnce(session.nativeId, "The thread of a workmux pane went on without the pane", {
      threadId: thread.id,
    });
    return false;
  });

  const syncAntigravity = Effect.fnUntraced(function* (
    session: PaneSession,
    pane: WorkmuxAntigravityPanes.AntigravityPane,
  ) {
    const { nativeId, filePath, sessionId } = session;
    // agy opens the conversation a moment before it writes the first prompt.
    const stats = yield* fileSystem.stat(filePath).pipe(Effect.option);
    if (Option.isNone(stats)) return;
    if (panes.cursor(nativeId) === undefined) yield* importAntigravity(session, pane);
    if (!openAntigravities.has(sessionId)) {
      const thread = yield* openThread(session);
      if (thread !== undefined) yield* isStillInPane(session, thread);
      openAntigravities.add(sessionId);
    }
    const cursor = panes.cursor(nativeId);
    if (cursor === undefined || Number(stats.value.size) <= cursor.offset) return;
    const { lines, end } = yield* readAntigravityTranscript(filePath, cursor.offset);
    const found = antigravityTurnInputs(sessionId, lines, cursor.inTurn);
    if (found.inputs.length > 0) {
      const thread = yield* openThread(session);
      if (thread === undefined || !(yield* isStillInPane(session, thread))) return;
    }
    yield* takeInputs(session, { ...found, end });
  });

  /** Pi's follower moves the cursor over what its run shows, so this only takes what is after it. */
  const syncPi = Effect.fnUntraced(function* (session: PaneSession, pane: WorkmuxPiPanes.PiPane) {
    const { nativeId } = session;
    if (!(yield* panes.releaseOwnProcess(nativeId))) return;
    if (panes.cursor(nativeId) === undefined) yield* importPi(session, pane);
    const cursor = panes.cursor(nativeId);
    const follower = panes.follower(nativeId);
    if (cursor === undefined || panes.hasAdoption(nativeId) || follower?.held === false) return;
    if (pane.entryCount <= cursor.offset) return;
    const { entries, sent } = yield* piPanes.entriesFrom(pane, cursor.offset);
    const { inputs, inTurn, undecidedAt } = piTurnInputs(
      session.sessionId,
      entries,
      cursor.offset,
      cursor.inTurn,
    );
    const input = inputs.find(({ start }) => {
      const id = text(field(entries[start - cursor.offset], "id"));
      return id === undefined || !sent.includes(id);
    });
    if (input === undefined) {
      // A turn that was cut short by a T3 restart stays for the run that continues it.
      if (follower === undefined && !cursor.inTurn) {
        yield* panes.setCursor(nativeId, {
          offset: undecidedAt ?? cursor.offset + entries.length,
          inTurn,
        });
      }
      return;
    }
    const thread = yield* openThread(session);
    if (thread === undefined) return;
    if (follower !== undefined) {
      // The follower waits at this message and goes on once the run has it.
      yield* bridgeInput(session, { ...input, event: { ...input.event, type: "steer" } });
      return;
    }
    // After a T3 restart, the run that was following continues before a next one starts.
    if (cursor.inTurn && thread.activeRunId !== null) return;
    // The cursor stays: a turn a T3 restart cut short continues from there before this one.
    yield* bridgeInput(session, input);
  });

  const configDirs = (driver: Exclude<Driver, "antigravity">) =>
    scanner.configDirs(driver).pipe(Effect.withTracerEnabled(false));

  /** Terminals share one agy home, so all their sessions go to the first enabled instance. */
  const antigravityInstance = Effect.fnUntraced(function* () {
    const { providerInstances } = yield* settings.getSettings;
    const instances = {
      // The default instance exists without an entry in the settings.
      [ANTIGRAVITY]: { driver: ProviderDriverKind.make(ANTIGRAVITY) },
      ...providerInstances,
    };
    const id = Object.entries(instances).find(
      ([, instance]) => instance.driver === ANTIGRAVITY && resolveProviderInstanceEnabled(instance),
    )?.[0];
    return id === undefined ? undefined : ProviderInstanceId.make(id);
  });

  // Untraced: it runs every two seconds, and mostly finds nothing.
  const sync = Effect.fnUntraced(function* () {
    yield* dropAbandonedAdoptions();
    for (const { configDir, providerInstanceId } of yield* configDirs("claudeAgent")) {
      for (const { cwd, sessionId, status } of yield* panes.list(configDir)) {
        const filePath =
          transcriptPaths.get(sessionId) ?? (yield* panes.transcriptPath({ configDir, sessionId }));
        // Claude writes the transcript with the first prompt.
        if (filePath === undefined) continue;
        transcriptPaths.set(sessionId, filePath);
        yield* syncClaude(
          {
            driver: "claudeAgent",
            providerInstanceId,
            sessionId,
            nativeId: sessionId,
            cwd,
            filePath,
          },
          status,
        ).pipe(reportFailure(sessionId));
      }
    }
    for (const { configDir, providerInstanceId } of yield* configDirs("pi")) {
      yield* piPanes.syncExtension(configDir);
      for (const pane of yield* piPanes.list(configDir)) {
        const { cwd, sessionFile, sessionId } = pane;
        yield* syncPi(
          {
            driver: "pi",
            providerInstanceId,
            sessionId,
            nativeId: sessionFile,
            cwd,
            filePath: sessionFile,
          },
          pane,
        ).pipe(reportFailure(sessionFile));
      }
    }
    const antigravities = yield* antigravityPanes.list;
    openAntigravities = openAntigravities.intersection(
      new Set(antigravities.map(({ sessionId }) => sessionId)),
    );
    if (antigravities.length === 0) return;
    const providerInstanceId = yield* antigravityInstance();
    if (providerInstanceId === undefined) return;
    for (const pane of antigravities) {
      const { cwd, sessionId } = pane;
      const filePath = antigravityPanes.transcriptPath(sessionId);
      yield* syncAntigravity(
        {
          driver: ANTIGRAVITY,
          providerInstanceId,
          sessionId,
          nativeId: sessionId,
          cwd,
          filePath,
        },
        pane,
      ).pipe(reportFailure(sessionId));
    }
  });

  yield* forkParked(
    sync().pipe(
      Effect.catchCause((cause) => reportOnce("", "Could not read workmux panes", { cause })),
      Effect.andThen(Effect.sleep(POLL_INTERVAL)),
      Effect.forever,
    ),
  );
});

export const layer = Layer.effectDiscard(make).pipe(Layer.provide(ProcessRunner.layer));
