import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import * as OrchestrationEngine from "../orchestration/Services/OrchestrationEngine.ts";
import * as ProjectionSnapshotQuery from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ProviderSessionDirectory from "../provider/Services/ProviderSessionDirectory.ts";
import * as AgentSessionScanner from "../project/AgentSessionScanner.ts";
import * as WorkmuxService from "./WorkmuxService.ts";
import { ProjectId, ThreadId } from "@t3tools/contracts";

const encoder = new TextEncoder();

type ChildProcessCommand = {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
};

function asChildProcessCommand(command: unknown): ChildProcessCommand {
  return command as ChildProcessCommand;
}

function makeMockHandle(stdout: string, exitCode = 0) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.make(encoder.encode(stdout)),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function makeTestLayer(deps: {
  spawner: any;
  snapshots?: any;
  engine?: any;
  scanner?: any;
  directory?: any;
}) {
  return Layer.mergeAll(
    Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, deps.spawner as any),
    Layer.succeed(ProjectionSnapshotQuery.ProjectionSnapshotQuery, deps.snapshots ?? ({} as any)),
    Layer.succeed(OrchestrationEngine.OrchestrationEngineService, deps.engine ?? ({} as any)),
    Layer.succeed(AgentSessionScanner.AgentSessionScanner, deps.scanner ?? ({} as any)),
    Layer.succeed(ProviderSessionDirectory.ProviderSessionDirectory, deps.directory ?? ({} as any)),
  ).pipe(Layer.provideMerge(NodeServices.layer));
}

describe("WorkmuxService", () => {
  it.effect("returns available=false when workmux binary is not found", () =>
    Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make(() =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "ChildProcessSpawner",
            method: "spawn",
            description: "Command not found",
          }),
        ),
      );

      const snapshots = ProjectionSnapshotQuery.ProjectionSnapshotQuery.of({
        getShellSnapshot: () => Effect.succeed({ projects: [], threads: [] } as any),
        getThreadDetailById: () => Effect.succeedNone,
      } as any);

      const engine = OrchestrationEngine.OrchestrationEngineService.of({
        dispatch: () => Effect.succeed({} as any),
      } as any);

      const scanner = AgentSessionScanner.AgentSessionScanner.of({
        scan: Effect.die("unused"),
        recentThreads: () => Effect.die("unused"),
      } as any);

      const directory = ProviderSessionDirectory.ProviderSessionDirectory.of({} as any);

      const service = yield* WorkmuxService.make.pipe(
        Effect.provide(makeTestLayer({ spawner, snapshots, engine, scanner, directory })),
      );

      const result = yield* service.status;
      expect(result.available).toBe(false);
      expect(result.agents).toHaveLength(0);
    }),
  );

  it.effect("parses status json and matches existing projects", () =>
    Effect.gen(function* () {
      const fakeStatus = `{"context":{"backend":"tmux"},"agents":[{"worktree":"exch-at","branch":"exch-at","project":"qcmlforge-exp","project_path":"/test/qcmlforge-exp","status":"working","elapsed_secs":120,"title":"Testing exch-at agent","pane_id":"%10","workdir":"/test/qcmlforge-exp/worktrees/exch-at","agent_kind":"claude","session":"qcml","window_name":"wm-exch","updated_ts":1789217810}]}`;

      const spawner = ChildProcessSpawner.make((rawCommand) => {
        const command = asChildProcessCommand(rawCommand);
        if (command.args[0] === "--version") {
          return Effect.succeed(makeMockHandle("workmux 0.1.0\n"));
        }
        return Effect.succeed(makeMockHandle(fakeStatus));
      });

      const existingProjectId = ProjectId.make("p123");
      const existingThreadId = ThreadId.make("t456");

      const snapshots = ProjectionSnapshotQuery.ProjectionSnapshotQuery.of({
        getShellSnapshot: () =>
          Effect.succeed({
            projects: [
              {
                id: existingProjectId,
                workspaceRoot: "/test/qcmlforge-exp/worktrees/exch-at",
                title: "qcmlforge-exp (exch-at)",
              },
            ],
            threads: [
              {
                id: existingThreadId,
                projectId: existingProjectId,
              },
            ],
          } as any),
        getThreadDetailById: () => Effect.succeedNone,
      } as any);

      const engine = OrchestrationEngine.OrchestrationEngineService.of({
        dispatch: () => Effect.succeed({} as any),
      } as any);

      const service = yield* WorkmuxService.make.pipe(
        Effect.provide(makeTestLayer({ spawner, snapshots, engine })),
      );

      const result = yield* service.status;
      expect(result.available).toBe(true);
      expect(result.agents).toHaveLength(1);
      const agent = result.agents[0]!;
      expect(agent.worktree).toBe("exch-at");
      expect(agent.status).toBe("working");
      expect(agent.agentKind).toBe("claude");
      expect(agent.existingProjectId).toBe(existingProjectId);
      expect(agent.existingThreadId).toBe(existingThreadId);
    }),
  );

  it.effect("captures terminal output using paneId", () =>
    Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make((rawCommand) => {
        const command = asChildProcessCommand(rawCommand);
        if (command.command === "tmux" && command.args[0] === "capture-pane") {
          return Effect.succeed(makeMockHandle("line 1\nline 2\nline 3\n"));
        }
        return Effect.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "ChildProcessSpawner",
            method: "spawn",
            description: "Unexpected command",
          }),
        );
      });

      const service = yield* WorkmuxService.make.pipe(Effect.provide(makeTestLayer({ spawner })));

      const result = yield* service.capture({ paneId: "%10", lines: 50 });
      expect(result.output).toBe("line 1\nline 2\nline 3\n");
    }),
  );

  it.effect("creates project and thread on pullSession for non-existing project", () =>
    Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make(() =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "ChildProcessSpawner",
            method: "spawn",
            description: "unused",
          }),
        ),
      );
      const dispatchedCommands: Array<any> = [];

      const snapshots = ProjectionSnapshotQuery.ProjectionSnapshotQuery.of({
        getShellSnapshot: () => Effect.succeed({ projects: [], threads: [] } as any),
        getThreadDetailById: () => Effect.succeedNone,
      } as any);

      const engine = OrchestrationEngine.OrchestrationEngineService.of({
        dispatch: (cmd: any) => {
          dispatchedCommands.push(cmd);
          return Effect.succeed({} as any);
        },
      } as any);

      const service = yield* WorkmuxService.make.pipe(
        Effect.provide(makeTestLayer({ spawner, snapshots, engine })),
      );

      const result = yield* service.pullSession({
        worktree: "my-worktree",
        workdir: "/path/to/my-worktree",
        project: "my-project",
        agentKind: "generic",
        title: "My task title",
      });

      expect(result.projectId).toBeDefined();
      expect(result.threadId).toBeDefined();
      expect(dispatchedCommands.some((c) => c.type === "project.create")).toBe(true);
      expect(dispatchedCommands.some((c) => c.type === "thread.create")).toBe(true);
    }),
  );
});
