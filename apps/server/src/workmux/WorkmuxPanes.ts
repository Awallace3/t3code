import * as HostProcess from "@t3tools/shared/HostProcess";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import { isProcessAlive } from "../serverRuntimeState.ts";
import * as ServerSettings from "../serverSettings.ts";
import { comparablePrompt } from "./ClaudeTranscript.ts";

const TMUX_TIMEOUT = "5 seconds";
/**
 * Claude wraps a larger paste in `<pasted_content>`, which its model trusts less than typed text.
 * Pastes this small stay plain text, and unlike typed keys they keep newlines from submitting.
 */
const PASTE_CHUNK_LINES = 2;
const PASTE_CHUNK_CHARS = 200;
/** Within what tmux takes as one argument, in whatever script the prompt is written. */
const WHOLE_PASTE_CHARS = 3_500;
const PASTE_CHUNK_GAP = "40 millis";
/** An Enter that arrives with the paste becomes part of it. */
const SUBMIT_DELAY = "300 millis";
const PASTE_BUFFER = "t3code-prompt";
/** Local commands such as `/cost` never reach the transcript, so their entries are never claimed. */
const MAX_SENT_PROMPTS = 20;

const WorkmuxAgentState = Schema.fromJsonString(
  Schema.Struct({
    pane_key: Schema.Struct({
      backend: Schema.String,
      instance: Schema.String,
      pane_id: Schema.String,
    }),
    agent_kind: Schema.optional(Schema.NullOr(Schema.String)),
    agent_session_id: Schema.optional(Schema.NullOr(Schema.String)),
    session_name: Schema.optional(Schema.NullOr(Schema.String)),
    window_name: Schema.optional(Schema.NullOr(Schema.String)),
    pane_pid: Schema.optional(Schema.NullOr(Schema.Number)),
    status: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);
const decodeAgentState = Schema.decodeUnknownOption(WorkmuxAgentState);

// Claude Code keeps one of these per running process, named by its pid.
const ClaudeProcessState = Schema.fromJsonString(
  Schema.Struct({
    pid: Schema.Number,
    sessionId: Schema.String,
    cwd: Schema.String,
    procStart: Schema.optional(Schema.String),
    entrypoint: Schema.optional(Schema.String),
    status: Schema.optional(Schema.String),
  }),
);
const decodeClaudeProcess = Schema.decodeUnknownOption(ClaudeProcessState);

const AdoptedPrompt = Schema.Struct({
  threadId: ThreadId,
  prompt: Schema.String,
  uuid: Schema.String,
  offset: Schema.Number,
});
/** A prompt already in the pane's session, which its T3 run follows instead of sending. */
export type AdoptedPrompt = typeof AdoptedPrompt.Type;

const TranscriptCursor = Schema.Struct({ offset: Schema.Number, inTurn: Schema.Boolean });
/** How far a session's transcript is in T3: a byte offset, or an entry index for Pi. */
export type TranscriptCursor = typeof TranscriptCursor.Type;

/** On disk, because a prompt T3 forgets across a restart would run or be sent twice. */
const SessionState = Schema.Struct({
  cursor: Schema.optional(TranscriptCursor),
  sent: Schema.Array(Schema.String),
  adoptions: Schema.Array(AdoptedPrompt),
});
type SessionState = typeof SessionState.Type;
const SessionStates = Schema.fromJsonString(Schema.Record(Schema.String, SessionState));
const decodeSessionStates = Schema.decodeUnknownOption(SessionStates);
const encodeSessionStates = Schema.encodeSync(SessionStates);
const NO_STATE: SessionState = { sent: [], adoptions: [] };

export interface TmuxPane {
  /** The pane's place in tmux, for messages: `session:window (%4)`. */
  readonly label: string;
  readonly paneId: string;
  readonly tmuxSocket: string;
}

/** A tmux pane that workmux knows an agent runs in. */
export interface WorkmuxAgent extends TmuxPane {
  readonly kind: string;
  readonly sessionId: string | undefined;
  /** The pane's first process, usually a shell. */
  readonly panePid: number | undefined;
  /** What the agent's hooks last reported: `working`, `waiting` or `done`. */
  readonly status: string | undefined;
}

export interface WorkmuxPane extends TmuxPane {
  /** The Claude session running in the pane. */
  readonly sessionId: string;
  /** Where Claude started, which resuming its session needs. */
  readonly cwd: string;
  /** `busy`, `idle`, or `waiting` while a dialog has the keyboard. */
  readonly status: string;
}

export class WorkmuxPaneError extends Schema.TaggedError<WorkmuxPaneError>()("WorkmuxPaneError", {
  operation: Schema.Literals(["send", "interrupt"]),
  pane: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Could not ${this.operation === "send" ? "send the prompt to" : "interrupt the agent in"} tmux pane ${this.pane}.`;
  }
}

/** A pane session's T3 run, while it takes the session's entries itself. */
export interface PaneFollower {
  /** It waits for the bridge to add the message at the cursor to its run. */
  readonly held: boolean;
}

/**
 * The agent sessions that run in this machine's workmux tmux panes, and what T3 already did with
 * them. Workmux says which pane holds which Claude session; Claude's own process records say
 * whether that session is still running there. A Pi session goes by its file path here.
 */
export class WorkmuxPanes extends Context.Service<
  WorkmuxPanes,
  {
    readonly enabled: Effect.Effect<boolean>;
    readonly agents: Effect.Effect<ReadonlyArray<WorkmuxAgent>>;
    /** Live panes of a Claude home, or none while the setting is off. */
    readonly list: (configDir: string) => Effect.Effect<ReadonlyArray<WorkmuxPane>>;
    readonly find: (input: {
      readonly configDir: string;
      readonly sessionId: string;
    }) => Effect.Effect<WorkmuxPane | undefined>;
    readonly transcriptPath: (input: {
      readonly configDir: string;
      readonly sessionId: string;
    }) => Effect.Effect<string | undefined>;
    /**
     * Types a prompt into the pane and submits it. By default in the small pastes Claude keeps as
     * plain text.
     */
    readonly send: (
      pane: TmuxPane,
      prompt: string,
      options?: { readonly wholePastes?: boolean },
    ) => Effect.Effect<void, WorkmuxPaneError>;
    readonly interrupt: (pane: TmuxPane) => Effect.Effect<void, WorkmuxPaneError>;
    /** Presses one key, by its tmux name. */
    readonly press: (pane: TmuxPane, key: string) => Effect.Effect<void, WorkmuxPaneError>;
    /** Prompts T3 sent, so the bridge does not take them for ones typed in the terminal. */
    readonly noteSent: (sessionId: string, prompt: string) => Effect.Effect<void>;
    readonly claimSent: (sessionId: string, prompt: string) => Effect.Effect<boolean>;
    /** Prompts typed in the terminal whose T3 run is about to start. */
    readonly offerAdoption: (sessionId: string, adopted: AdoptedPrompt) => Effect.Effect<void>;
    readonly claimAdoption: (
      sessionId: string,
      prompt: string,
    ) => Effect.Effect<AdoptedPrompt | undefined>;
    readonly dropAdoption: (sessionId: string, uuid: string) => Effect.Effect<void>;
    readonly hasAdoption: (sessionId: string) => boolean;
    readonly pendingAdoptions: () => ReadonlyArray<AdoptedPrompt & { readonly sessionId: string }>;
    /** Whether a T3 run already took a transcript input: one waiting for its run does not count. */
    readonly hasRun: (
      sessionId: string,
      input: { readonly uuid: string; readonly start: number; readonly text: string },
    ) => boolean;
    readonly cursor: (sessionId: string) => TranscriptCursor | undefined;
    readonly setCursor: (sessionId: string, cursor: TranscriptCursor) => Effect.Effect<void>;
    /** Forgets the cursor, because T3 runs the session itself and shows those turns. */
    readonly clearCursor: (sessionId: string) => Effect.Effect<void>;
    readonly follower: (sessionId: string) => PaneFollower | undefined;
    readonly setFollower: (sessionId: string, follower: PaneFollower | undefined) => void;
    /** `closeIfIdle` ends a process T3 runs for a session, so that its pane can be used. */
    readonly trackOwnProcess: (sessionId: string, closeIfIdle: Effect.Effect<void>) => () => void;
    /** Ends T3's idle process for a session. False until it is gone. */
    readonly releaseOwnProcess: (sessionId: string) => Effect.Effect<boolean>;
  }
>()("t3/workmux/WorkmuxPanes") {}

/** Splits a prompt into pastes that Claude keeps as plain text. */
function pasteChunks(prompt: string): ReadonlyArray<string> {
  const chunks: Array<string> = [];
  let chunk = "";
  let newlines = 0;
  for (const { segment } of new Intl.Segmenter().segment(prompt)) {
    chunk += segment;
    if (segment === "\n") newlines += 1;
    if (newlines === PASTE_CHUNK_LINES || chunk.length >= PASTE_CHUNK_CHARS) {
      chunks.push(chunk);
      chunk = "";
      newlines = 0;
    }
  }
  if (chunk !== "") chunks.push(chunk);
  return chunks;
}

/** Splits a prompt only where it must, for agents that trim the spaces around each paste. */
function wholePasteChunks(prompt: string): ReadonlyArray<string> {
  const chunks: Array<string> = [];
  let chunk = "";
  for (const { segment } of new Intl.Segmenter().segment(prompt)) {
    if (chunk.length >= WHOLE_PASTE_CHARS && !/\s$/.test(chunk) && /^\S/.test(segment)) {
      chunks.push(chunk);
      chunk = "";
    }
    chunk += segment;
  }
  if (chunk !== "") chunks.push(chunk);
  return chunks;
}

/** tmux ends a command at an argument's trailing `;`. */
const tmuxArgument = (value: string) => (value.endsWith(";") ? `${value.slice(0, -1)}\\;` : value);

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const settings = yield* ServerSettings.ServerSettingsService;
  const home = yield* HostProcess.HomeDirectory;
  const environment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const agentsDir = path.join(
    environment.XDG_STATE_HOME?.trim() || path.join(home, ".local", "state"),
    "workmux",
    "agents",
  );
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const statePath = path.join(stateDir, "workmux-threads.json");
  const saving = yield* Semaphore.make(1);
  const sessions = new Map(
    Object.entries(
      Option.getOrElse(
        decodeSessionStates(
          yield* fileSystem.readFileString(statePath).pipe(Effect.orElseSucceed(() => "")),
        ),
        () => ({}),
      ),
    ),
  );
  const ownProcesses = new Map<string, Effect.Effect<void>>();
  const followers = new Map<string, PaneFollower>();

  const stateOf = (sessionId: string) => sessions.get(sessionId) ?? NO_STATE;
  const update = Effect.fnUntraced(function* (sessionId: string, patch: Partial<SessionState>) {
    sessions.set(sessionId, { ...stateOf(sessionId), ...patch });
    yield* saving.withPermit(
      Effect.suspend(() =>
        writeFileStringAtomically({
          filePath: statePath,
          contents: encodeSessionStates(Object.fromEntries(sessions)),
        }),
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.catch((cause) => Effect.logWarning("Could not save workmux state", { cause })),
      ),
    );
  });

  // Untraced below: the bridge and every followed turn poll these.
  const readJsonFiles = Effect.fnUntraced(function* (directory: string) {
    const names = yield* fileSystem
      .readDirectory(directory)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    return yield* Effect.forEach(
      names.filter((name) => name.endsWith(".json")),
      (name) =>
        fileSystem.readFileString(path.join(directory, name)).pipe(Effect.orElseSucceed(() => "")),
      { concurrency: 8 },
    );
  });

  /** Pids are reused, across reboots above all; Claude records when its process started. */
  const isSameProcess = Effect.fnUntraced(function* (pid: number, procStart: string | undefined) {
    if (!isProcessAlive(pid)) return false;
    if (platform !== "linux" || procStart === undefined) return true;
    const stat = yield* fileSystem
      .readFileString(`/proc/${pid}/stat`)
      .pipe(Effect.orElseSucceed(() => ""));
    // The command in field 2 can hold spaces; the start time is field 22.
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] === procStart;
  });

  const enabled = settings.getSettings.pipe(
    Effect.map((current) => current.workmuxThreads),
    Effect.orElseSucceed(() => false),
  );

  // The panes of each kind of agent are listed right after each other.
  const agents = yield* readJsonFiles(agentsDir).pipe(
    Effect.map((files) =>
      files.flatMap((contents): ReadonlyArray<WorkmuxAgent> => {
        const agent = Option.getOrUndefined(decodeAgentState(contents));
        if (agent?.pane_key.backend !== "tmux" || !agent.agent_kind) return [];
        const { instance, pane_id: paneId } = agent.pane_key;
        return [
          {
            kind: agent.agent_kind,
            label: `${agent.session_name ?? "tmux"}:${agent.window_name ?? "window"} (${paneId})`,
            paneId,
            tmuxSocket: instance,
            sessionId: agent.agent_session_id ?? undefined,
            panePid: agent.pane_pid ?? undefined,
            status: agent.status ?? undefined,
          },
        ];
      }),
    ),
    Effect.cachedWithTTL("1 second"),
  );

  const list: WorkmuxPanes["Service"]["list"] = Effect.fnUntraced(function* (configDir) {
    if (!(yield* enabled)) return [];
    const claudes = (yield* agents).filter(({ kind }) => kind === "claude");
    if (claudes.length === 0) return [];
    const running = new Map<string, { readonly status: string; readonly cwd: string }>();
    for (const contents of yield* readJsonFiles(path.join(configDir, "sessions"))) {
      const process = Option.getOrUndefined(decodeClaudeProcess(contents));
      if (
        process !== undefined &&
        // T3's own Claude can hold the session too, before it hands it over.
        process.entrypoint === "cli" &&
        (yield* isSameProcess(process.pid, process.procStart))
      ) {
        running.set(process.sessionId, {
          status: process.status ?? "idle",
          cwd: process.cwd,
        });
      }
    }
    return claudes.flatMap(({ label, paneId, tmuxSocket, sessionId = "" }) => {
      const process = running.get(sessionId);
      return process === undefined ? [] : [{ label, paneId, tmuxSocket, sessionId, ...process }];
    });
  });

  const tmux = Effect.fnUntraced(function* (
    pane: TmuxPane,
    operation: WorkmuxPaneError["operation"],
    args: ReadonlyArray<string>,
  ) {
    const failed = (cause: unknown) => new WorkmuxPaneError({ operation, pane: pane.label, cause });
    const result = yield* runner
      .run({ command: "tmux", args: ["-S", pane.tmuxSocket, ...args], timeout: TMUX_TIMEOUT })
      .pipe(Effect.mapError(failed));
    if (result.code !== 0) return yield* failed(result.stderr);
  });

  const send: WorkmuxPanes["Service"]["send"] = Effect.fn("WorkmuxPanes.send")(
    function* (pane, prompt, options) {
      // A lone Escape byte or a bracketed-paste end inside the prompt would act as keys.
      const printable = prompt.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
      for (const chunk of options?.wholePastes === true
        ? wholePasteChunks(printable)
        : pasteChunks(printable)) {
        yield* tmux(pane, "send", [
          "set-buffer",
          "-b",
          PASTE_BUFFER,
          "--",
          tmuxArgument(chunk),
          ";",
          "paste-buffer",
          "-p",
          "-r",
          "-d",
          "-b",
          PASTE_BUFFER,
          "-t",
          pane.paneId,
        ]);
        yield* Effect.sleep(PASTE_CHUNK_GAP);
      }
      yield* Effect.sleep(SUBMIT_DELAY);
      yield* tmux(pane, "send", ["send-keys", "-t", pane.paneId, "Enter"]);
    },
  );

  return WorkmuxPanes.of({
    enabled,
    agents,
    list,
    find: Effect.fnUntraced(function* ({ configDir, sessionId }) {
      return (yield* list(configDir)).find((pane) => pane.sessionId === sessionId);
    }),
    transcriptPath: Effect.fn("WorkmuxPanes.transcriptPath")(function* ({ configDir, sessionId }) {
      const projectsDir = path.join(configDir, "projects");
      const projects = yield* fileSystem
        .readDirectory(projectsDir)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      for (const project of projects) {
        const candidate = path.join(projectsDir, project, `${sessionId}.jsonl`);
        if (yield* fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false))) {
          return candidate;
        }
      }
      return undefined;
    }),
    send,
    interrupt: Effect.fn("WorkmuxPanes.interrupt")(function* (pane) {
      yield* tmux(pane, "interrupt", ["send-keys", "-t", pane.paneId, "Escape"]);
    }),
    press: Effect.fn("WorkmuxPanes.press")(function* (pane, key) {
      yield* tmux(pane, "send", ["send-keys", "-t", pane.paneId, key]);
    }),
    noteSent: Effect.fnUntraced(function* (sessionId, prompt) {
      yield* update(sessionId, {
        sent: [...stateOf(sessionId).sent.slice(1 - MAX_SENT_PROMPTS), comparablePrompt(prompt)],
      });
    }),
    claimSent: Effect.fnUntraced(function* (sessionId, prompt) {
      const { sent } = stateOf(sessionId);
      const index = sent.indexOf(comparablePrompt(prompt));
      if (index === -1) return false;
      yield* update(sessionId, { sent: sent.toSpliced(index, 1) });
      return true;
    }),
    offerAdoption: Effect.fnUntraced(function* (sessionId, adopted) {
      yield* update(sessionId, {
        adoptions: [
          ...stateOf(sessionId).adoptions.filter(({ uuid }) => uuid !== adopted.uuid),
          { ...adopted, prompt: comparablePrompt(adopted.prompt) },
        ],
      });
    }),
    claimAdoption: Effect.fnUntraced(function* (sessionId, prompt) {
      const { adoptions } = stateOf(sessionId);
      // T3 can put context of its own before the user's words.
      const wanted = comparablePrompt(prompt);
      const adopted = adoptions.find((entry) => wanted.endsWith(entry.prompt));
      if (adopted === undefined) return undefined;
      yield* update(sessionId, { adoptions: adoptions.filter((entry) => entry !== adopted) });
      return adopted;
    }),
    dropAdoption: Effect.fnUntraced(function* (sessionId, uuid) {
      yield* update(sessionId, {
        adoptions: stateOf(sessionId).adoptions.filter((entry) => entry.uuid !== uuid),
      });
    }),
    pendingAdoptions: () =>
      [...sessions].flatMap(([sessionId, { adoptions }]) =>
        adoptions.map((adopted) => ({ ...adopted, sessionId })),
      ),
    hasAdoption: (sessionId) => stateOf(sessionId).adoptions.length > 0,
    hasRun: (sessionId, input) => {
      const { adoptions, cursor, sent } = stateOf(sessionId);
      if (adoptions.some(({ uuid }) => uuid === input.uuid)) return false;
      return (
        (cursor !== undefined && input.start < cursor.offset) ||
        sent.includes(comparablePrompt(input.text))
      );
    },
    cursor: (sessionId) => stateOf(sessionId).cursor,
    setCursor: Effect.fnUntraced(function* (sessionId, cursor) {
      yield* update(sessionId, { cursor });
    }),
    clearCursor: Effect.fnUntraced(function* (sessionId) {
      if (stateOf(sessionId).cursor !== undefined) yield* update(sessionId, { cursor: undefined });
    }),
    follower: (sessionId) => followers.get(sessionId),
    setFollower: (sessionId, follower) => {
      if (follower === undefined) followers.delete(sessionId);
      else followers.set(sessionId, follower);
    },
    trackOwnProcess: (sessionId, closeIfIdle) => {
      ownProcesses.set(sessionId, closeIfIdle);
      return () => {
        if (ownProcesses.get(sessionId) === closeIfIdle) ownProcesses.delete(sessionId);
      };
    },
    // Untraced: the bridge calls it for every pane on every poll.
    releaseOwnProcess: Effect.fnUntraced(function* (sessionId) {
      const closeIfIdle = ownProcesses.get(sessionId);
      if (closeIfIdle === undefined) return true;
      // Its messages end after this, and a turn started before that would fail with them.
      yield* closeIfIdle;
      return false;
    }),
  });
});

export const layer = Layer.effect(WorkmuxPanes, make).pipe(Layer.provide(ProcessRunner.layer));
