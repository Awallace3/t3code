import * as NodeOS from "node:os";
import {
  CommandId,
  DEFAULT_MODEL,
  DEFAULT_MODEL_BY_PROVIDER,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  WorkmuxError,
  type WorkmuxAgent,
  type WorkmuxCaptureInput,
  type WorkmuxCaptureResult,
  type WorkmuxPullSessionInput,
  type WorkmuxPullSessionResult,
  type WorkmuxStatusResult,
} from "@t3tools/contracts";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as ChildProcess from "effect/unstable/process/ChildProcess";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as OrchestrationEngine from "../orchestration/Services/OrchestrationEngine.ts";
import * as ProjectionSnapshotQuery from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ProviderSessionDirectory from "../provider/Services/ProviderSessionDirectory.ts";
import * as AgentSessionScanner from "../project/AgentSessionScanner.ts";
import { importRecentAgentThreads } from "../project/AgentSessionImporter.ts";
import { expandHomePath } from "../pathExpansion.ts";

export class WorkmuxService extends Context.Service<
  WorkmuxService,
  {
    readonly status: Effect.Effect<WorkmuxStatusResult>;
    readonly capture: (
      input: WorkmuxCaptureInput,
    ) => Effect.Effect<WorkmuxCaptureResult, WorkmuxError>;
    readonly pullSession: (
      input: WorkmuxPullSessionInput,
    ) => Effect.Effect<WorkmuxPullSessionResult, WorkmuxError>;
  }
>()("t3/workmux/WorkmuxService") {}

interface RawWorkmuxStatus {
  readonly agents?: ReadonlyArray<{
    readonly worktree: string;
    readonly branch: string;
    readonly project?: string | null;
    readonly project_path?: string | null;
    readonly status: string;
    readonly elapsed_secs?: number | null;
    readonly title: string;
    readonly pane_id?: string | null;
    readonly workdir: string;
    readonly agent_kind: string;
    readonly session?: string | null;
    readonly window_name?: string | null;
    readonly updated_ts?: number | null;
  }>;
}

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const engine = yield* OrchestrationEngine.OrchestrationEngineService;
  const snapshots = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;
  const scanner = yield* AgentSessionScanner.AgentSessionScanner;
  const directory = yield* ProviderSessionDirectory.ProviderSessionDirectory;
  const crypto = yield* Crypto.Crypto;

  const homeDir = NodeOS.homedir();

  const nextUuid = crypto.randomUUIDv4.pipe(Effect.orDie);

  const resolveWorkmuxExecutable = Effect.gen(function* () {
    const candidates = [
      "workmux",
      path.join(homeDir, ".local/bin/workmux"),
      path.join(homeDir, ".cargo/bin/workmux"),
    ];

    for (const candidate of candidates) {
      const check = yield* spawner
        .string(ChildProcess.make(candidate, ["--version"], { stdin: "ignore", stderr: "ignore" }))
        .pipe(
          Effect.timeout("2 seconds"),
          Effect.as(candidate),
          Effect.orElseSucceed(() => null),
        );
      if (check !== null) {
        return check;
      }
    }
    return null;
  });

  const status: WorkmuxService["Service"]["status"] = Effect.gen(function* () {
    const executable = yield* resolveWorkmuxExecutable;
    if (executable === null) {
      return {
        available: false,
        agents: [],
        error:
          "Workmux executable not found in PATH or standard install locations (~/.local/bin, ~/.cargo/bin)",
      };
    }

    const output = yield* spawner
      .string(
        ChildProcess.make(executable, ["status", "--json", "--all"], {
          stdin: "ignore",
          stderr: "ignore",
        }),
      )
      .pipe(
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed(() => ""),
      );

    const decodeResult = Schema.decodeOption(Schema.fromJsonString(Schema.Unknown))(output);

    const parsed = Option.getOrNull(decodeResult) as RawWorkmuxStatus | null;
    if (!parsed) {
      return {
        available: false,
        agents: [],
        error: "Failed to parse workmux status output",
      };
    }

    const rawAgents = parsed.agents ?? [];
    const shellSnapshot = yield* snapshots
      .getShellSnapshot()
      .pipe(Effect.orElseSucceed(() => ({ projects: [], threads: [] })));

    const agents: Array<WorkmuxAgent> = [];
    for (const raw of rawAgents) {
      const normalizedWorkdir = normalizeProjectPathForComparison(
        path.resolve(expandHomePath(raw.workdir)),
      );

      const matchingProject = shellSnapshot.projects.find((p) => {
        const pRoot = normalizeProjectPathForComparison(
          path.resolve(expandHomePath(p.workspaceRoot)),
        );
        return pRoot === normalizedWorkdir;
      });

      let existingThreadId: ThreadId | null = null;
      if (matchingProject) {
        const projectThreads = shellSnapshot.threads.filter(
          (t) => t.projectId === matchingProject.id,
        );
        if (projectThreads.length > 0) {
          existingThreadId = projectThreads[projectThreads.length - 1]?.id ?? null;
        }
      }

      agents.push({
        worktree: raw.worktree,
        branch: raw.branch,
        project: raw.project ?? null,
        projectPath: raw.project_path ?? null,
        workdir: raw.workdir,
        agentKind: raw.agent_kind,
        status: raw.status,
        elapsedSecs: typeof raw.elapsed_secs === "number" ? raw.elapsed_secs : null,
        title: raw.title,
        paneId: raw.pane_id ?? null,
        session: raw.session ?? null,
        windowName: raw.window_name ?? null,
        updatedTs: typeof raw.updated_ts === "number" ? raw.updated_ts : null,
        existingProjectId: matchingProject ? matchingProject.id : null,
        existingThreadId,
      });
    }

    return {
      available: true,
      agents,
      error: null,
    };
  });

  const capture = (input: WorkmuxCaptureInput): Effect.Effect<WorkmuxCaptureResult, WorkmuxError> =>
    Effect.gen(function* () {
      const lineCount = input.lines ?? 100;

      if (input.paneId && input.paneId.trim().length > 0) {
        const tmuxOutput = yield* spawner
          .string(
            ChildProcess.make(
              "tmux",
              ["capture-pane", "-p", "-t", input.paneId.trim(), "-S", `-${lineCount}`],
              {
                stdin: "ignore",
                stderr: "ignore",
              },
            ),
          )
          .pipe(
            Effect.timeout("3 seconds"),
            Effect.orElseSucceed(() => null),
          );

        if (tmuxOutput !== null && tmuxOutput.length > 0) {
          return { output: tmuxOutput };
        }
      }

      const executable = yield* resolveWorkmuxExecutable;
      if (executable === null) {
        return yield* new WorkmuxError({
          operation: "capture",
          detail: "Workmux executable not found",
        });
      }

      if (!input.worktree) {
        return yield* new WorkmuxError({
          operation: "capture",
          detail: "Neither paneId nor worktree handle was provided",
        });
      }

      const captureOutput = yield* spawner
        .string(
          ChildProcess.make(executable, ["capture", input.worktree, "-n", String(lineCount)], {
            stdin: "ignore",
            stderr: "ignore",
          }),
        )
        .pipe(
          Effect.timeout("5 seconds"),
          Effect.mapError(
            (cause) =>
              new WorkmuxError({
                operation: "capture",
                detail: cause instanceof Error ? cause.message : String(cause),
              }),
          ),
        );

      return { output: captureOutput };
    });

  const importPiSessions = (projectId: ProjectId, workdir: string, fallbackTitle: string) =>
    Effect.gen(function* () {
      const slug = workdir.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\//g, "-");
      const piDir = path.join(homeDir, ".pi/agent/sessions", `--${slug}--`);
      const dirExists = yield* fileSystem.exists(piDir);
      if (!dirExists) return 0;

      const entries = yield* fileSystem
        .readDirectory(piDir)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      const jsonlFiles = entries.filter((e) => e.endsWith(".jsonl"));
      if (jsonlFiles.length === 0) return 0;

      let imported = 0;
      for (const file of jsonlFiles) {
        const filePath = path.join(piDir, file);
        const text = yield* fileSystem
          .readFileString(filePath)
          .pipe(Effect.orElseSucceed(() => ""));
        if (!text) continue;

        const lines = text.trim().split("\n");
        let sessionId: string | null = null;
        let sessionTimestamp = DateTime.formatIso(yield* DateTime.now);
        const messages: Array<{ role: "user" | "assistant"; text: string; time: string }> = [];

        for (const line of lines) {
          const decodeLine = Schema.decodeOption(Schema.fromJsonString(Schema.Unknown))(line);
          const obj = Option.getOrNull(decodeLine) as any;
          if (!obj) continue;
          if (obj.type === "session" && obj.id) {
            sessionId = obj.id;
            if (obj.timestamp) sessionTimestamp = obj.timestamp;
          }
          if (obj.type === "message" && obj.message) {
            const content = obj.message.content;
            const msgText = Array.isArray(content)
              ? content
                  .filter((c) => c.type === "text")
                  .map((c) => c.text)
                  .join("\n")
              : typeof content === "string"
                ? content
                : "";
            if (msgText.trim()) {
              messages.push({
                role: obj.message.role === "assistant" ? "assistant" : "user",
                text: msgText.trim(),
                time: obj.timestamp || sessionTimestamp,
              });
            }
          }
        }

        if (!sessionId) continue;
        const threadId = ThreadId.make(`import:pi:${sessionId}`);
        const existingThread = yield* snapshots.getThreadDetailById(threadId);

        if (Option.isNone(existingThread)) {
          const firstUser = messages.find((m) => m.role === "user");
          const derivedTitle = firstUser ? firstUser.text.split("\n")[0]?.slice(0, 100) : null;
          const defaultClaudeDriver = ProviderDriverKind.make("claudeAgent");
          yield* engine.dispatch({
            type: "thread.create",
            commandId: CommandId.make(yield* nextUuid),
            threadId,
            projectId,
            title: derivedTitle || fallbackTitle,
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: DEFAULT_MODEL_BY_PROVIDER[defaultClaudeDriver] ?? DEFAULT_MODEL,
            },
            runtimeMode: DEFAULT_RUNTIME_MODE,
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            branch: null,
            worktreePath: null,
            createdAt: sessionTimestamp,
          });

          if (messages.length > 0) {
            yield* engine.dispatch({
              type: "thread.history.import",
              commandId: CommandId.make(yield* nextUuid),
              threadId,
              messages: messages.map((m, idx) => ({
                messageId: MessageId.make(`${threadId}:${String(idx).padStart(6, "0")}`),
                role: m.role,
                text: m.text,
                createdAt: m.time,
              })),
            });
          }
          imported += 1;
        }
      }
      return imported;
    }).pipe(Effect.orElseSucceed(() => 0));

  const pullSession = (
    input: WorkmuxPullSessionInput,
  ): Effect.Effect<WorkmuxPullSessionResult, WorkmuxError> =>
    Effect.gen(function* () {
      const resolvedWorkdir = path.resolve(expandHomePath(input.workdir.trim()));
      const normalizedWorkdir = normalizeProjectPathForComparison(resolvedWorkdir);

      const snapshot = yield* snapshots.getShellSnapshot().pipe(
        Effect.mapError(
          (cause) =>
            new WorkmuxError({
              operation: "pullSession",
              detail: `Failed to query projects: ${cause}`,
            }),
        ),
      );

      let projectId: ProjectId;
      const existingProject = snapshot.projects.find((p) => {
        const pRoot = normalizeProjectPathForComparison(
          path.resolve(expandHomePath(p.workspaceRoot)),
        );
        return pRoot === normalizedWorkdir;
      });

      if (existingProject) {
        projectId = existingProject.id;
      } else {
        const newId = ProjectId.make(yield* nextUuid);
        const title = input.project ? `${input.project} (${input.worktree})` : input.worktree;

        yield* engine
          .dispatch({
            type: "project.create",
            commandId: CommandId.make(yield* nextUuid),
            projectId: newId,
            title,
            workspaceRoot: resolvedWorkdir,
            createdAt: DateTime.formatIso(yield* DateTime.now),
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new WorkmuxError({
                  operation: "pullSession",
                  detail: `Failed to create project: ${cause}`,
                }),
            ),
          );

        projectId = newId;
      }

      let importedCount = 0;

      if (input.agentKind === "claude") {
        const claudeImport = yield* importRecentAgentThreads({
          projectId,
          expectedWorkspaceRoot: resolvedWorkdir,
        }).pipe(
          Effect.provideService(AgentSessionScanner.AgentSessionScanner, scanner),
          Effect.provideService(OrchestrationEngine.OrchestrationEngineService, engine),
          Effect.provideService(ProjectionSnapshotQuery.ProjectionSnapshotQuery, snapshots),
          Effect.provideService(Crypto.Crypto, crypto),
          Effect.provideService(ProviderSessionDirectory.ProviderSessionDirectory, directory),
          Effect.orElseSucceed(() => ({ importedCount: 0, skippedCount: 0 })),
        );
        importedCount = claudeImport.importedCount;
      } else if (input.agentKind === "pi") {
        importedCount = yield* importPiSessions(
          projectId,
          resolvedWorkdir,
          input.title || input.worktree,
        );
      }

      // Check existing or newly created threads
      const freshSnap = yield* snapshots.getShellSnapshot().pipe(
        Effect.mapError(
          (cause) =>
            new WorkmuxError({
              operation: "pullSession",
              detail: `Failed to query project threads: ${cause}`,
            }),
        ),
      );
      const projectThreads = freshSnap.threads.filter((t) => t.projectId === projectId);

      let targetThreadId: ThreadId | null = null;
      if (projectThreads.length > 0) {
        targetThreadId = projectThreads[projectThreads.length - 1]?.id ?? null;
      } else {
        // Create a new thread for this project if none exist
        const newThreadId = ThreadId.make(yield* nextUuid);
        const defaultClaudeDriver = ProviderDriverKind.make("claudeAgent");
        yield* engine
          .dispatch({
            type: "thread.create",
            commandId: CommandId.make(yield* nextUuid),
            threadId: newThreadId,
            projectId,
            title: input.title || input.worktree,
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: DEFAULT_MODEL_BY_PROVIDER[defaultClaudeDriver] ?? DEFAULT_MODEL,
            },
            runtimeMode: DEFAULT_RUNTIME_MODE,
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            branch: null,
            worktreePath: null,
            createdAt: DateTime.formatIso(yield* DateTime.now),
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new WorkmuxError({
                  operation: "pullSession",
                  detail: `Failed to create thread: ${cause}`,
                }),
            ),
          );

        targetThreadId = newThreadId;
      }

      return {
        projectId,
        threadId: targetThreadId,
        importedCount,
      };
    });

  return WorkmuxService.of({
    status,
    capture,
    pullSession,
  });
});

export const layer = Layer.effect(WorkmuxService, make);
