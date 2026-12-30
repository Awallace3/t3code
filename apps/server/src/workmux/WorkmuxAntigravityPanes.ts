import * as NodeSqlite from "node:sqlite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as WorkmuxPanes from "./WorkmuxPanes.ts";

/** A pane's shell can start agy through a wrapper or two. */
const MAX_PROCESS_DEPTH = 4;
/** agy holds this file open for as long as it has the conversation open. */
const PRESENCE_LOCK = /\/presence\/([0-9a-f-]{36})\.lock$/;
const WAITING_STEP_STATUS = 9;
const RECENT_STEPS = 50;

export interface AntigravityPane extends WorkmuxPanes.TmuxPane {
  /** The conversation open in the pane. */
  readonly sessionId: string;
  readonly cwd: string;
  /** False once agy's hooks reported the end of a turn. A canceled turn never gets there. */
  readonly working: boolean;
}

interface OpenConversation {
  readonly lockLink: string;
  readonly cwd: string;
}

/**
 * The agy conversations open in this machine's workmux panes. Workmux knows which panes run agy but
 * not with which conversation, so that comes from the files the process has open. Linux only.
 */
export class WorkmuxAntigravityPanes extends Context.Service<
  WorkmuxAntigravityPanes,
  {
    readonly list: Effect.Effect<ReadonlyArray<AntigravityPane>>;
    readonly find: (sessionId: string) => Effect.Effect<AntigravityPane | undefined>;
    readonly transcriptPath: (sessionId: string) => string;
    /** Whether a permission prompt or question has the pane's keyboard. */
    readonly isWaiting: (sessionId: string) => Effect.Effect<boolean>;
  }
>()("t3/workmux/WorkmuxAntigravityPanes") {}

function hasWaitingStep(file: string): boolean {
  const database = new NodeSqlite.DatabaseSync(file, { readOnly: true });
  try {
    database.exec("PRAGMA busy_timeout = 100");
    return (
      database
        .prepare(
          "SELECT 1 FROM steps WHERE idx > (SELECT max(idx) FROM steps) - ? AND status = ? LIMIT 1",
        )
        .get(RECENT_STEPS, WAITING_STEP_STATUS) !== undefined
    );
  } finally {
    database.close();
  }
}

const make = Effect.gen(function* () {
  const panes = yield* WorkmuxPanes.WorkmuxPanes;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const root = path.join(yield* HostProcess.HomeDirectory, ".gemini", "antigravity-cli");
  const known = new Map<string, OpenConversation>();

  // Untraced below: the bridge and every followed turn poll these.
  const lockedSession = (link: string) =>
    fileSystem.readLink(link).pipe(
      Effect.map((target) => PRESENCE_LOCK.exec(target)?.[1]),
      Effect.orElseSucceed(() => undefined),
    );

  const findConversation = Effect.fnUntraced(function* (panePid: number) {
    let pids = [String(panePid)];
    for (let depth = 0; depth < MAX_PROCESS_DEPTH && pids.length > 0; depth += 1) {
      const children: Array<string> = [];
      for (const pid of pids) {
        const directory = `/proc/${pid}/fd`;
        const descriptors = yield* fileSystem
          .readDirectory(directory)
          .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
        for (const descriptor of descriptors) {
          const lockLink = `${directory}/${descriptor}`;
          const sessionId = yield* lockedSession(lockLink);
          if (sessionId === undefined) continue;
          const cwd = yield* fileSystem
            .readLink(`/proc/${pid}/cwd`)
            .pipe(Effect.orElseSucceed(() => undefined));
          if (cwd !== undefined) return { sessionId, lockLink, cwd };
        }
        const list = yield* fileSystem
          .readFileString(`/proc/${pid}/task/${pid}/children`)
          .pipe(Effect.orElseSucceed(() => ""));
        children.push(...list.split(" ").filter((child) => child.trim() !== ""));
      }
      pids = children;
    }
    return undefined;
  });

  const list: WorkmuxAntigravityPanes["Service"]["list"] = Effect.gen(function* () {
    if (platform !== "linux" || !(yield* panes.enabled)) return [];
    const found: Array<AntigravityPane> = [];
    const agents = (yield* panes.agents).filter(({ kind }) => kind === "agy");
    for (const { label, paneId, panePid, status, tmuxSocket } of agents) {
      if (panePid === undefined) continue;
      const key = `${tmuxSocket}:${paneId}:${panePid}`;
      const last = known.get(key);
      const lastSession = last === undefined ? undefined : yield* lockedSession(last.lockLink);
      const conversation =
        last !== undefined && lastSession !== undefined
          ? { ...last, sessionId: lastSession }
          : yield* findConversation(panePid);
      if (conversation === undefined) {
        known.delete(key);
        continue;
      }
      known.set(key, conversation);
      const { cwd, sessionId } = conversation;
      found.push({ label, paneId, tmuxSocket, sessionId, cwd, working: status !== "done" });
    }
    return found;
  });

  return WorkmuxAntigravityPanes.of({
    list,
    find: Effect.fnUntraced(function* (sessionId) {
      return (yield* list).find((pane) => pane.sessionId === sessionId);
    }),
    transcriptPath: (sessionId) =>
      path.join(root, "brain", sessionId, ".system_generated", "logs", "transcript_full.jsonl"),
    isWaiting: Effect.fnUntraced(function* (sessionId) {
      const file = path.join(root, "conversations", `${sessionId}.db`);
      // An unreadable database looks like one without a question.
      return yield* Effect.sync(() => {
        try {
          return hasWaitingStep(file);
        } catch {
          return false;
        }
      });
    }),
  });
});

export const layer = Layer.effect(WorkmuxAntigravityPanes, make);
