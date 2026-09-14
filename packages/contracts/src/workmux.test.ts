import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { WorkmuxAgent, WorkmuxStatusResult, WorkmuxPullSessionResult } from "./workmux.ts";
import { ProjectId, ThreadId } from "./baseSchemas.ts";

describe("Workmux schemas", () => {
  it("decodes WorkmuxAgent correctly", () => {
    const raw = {
      worktree: "exch-at",
      branch: "exch-at",
      project: "qcmlforge-exp",
      projectPath: "/home/awallace43/gits/qcmlforge-exp",
      workdir: "/home/awallace43/gits/qcmlforge-exp/worktrees/exch-at",
      agentKind: "claude",
      status: "working",
      elapsedSecs: 5123,
      title: "✳ qcmlforge cliff2 and ap3d3-ff retraining",
      paneId: "%44",
      session: "qcml",
      windowName: "wm-qcmlforge.exch-at",
      updatedTs: 1789217810,
      existingProjectId: ProjectId.make("project-123"),
      existingThreadId: ThreadId.make("thread-456"),
    };

    const decoded = Schema.decodeUnknownSync(WorkmuxAgent)(raw);
    expect(decoded.worktree).toBe("exch-at");
    expect(decoded.status).toBe("working");
    expect(decoded.existingProjectId).toBe("project-123");
  });

  it("decodes WorkmuxStatusResult with available=false", () => {
    const raw = {
      available: false,
      agents: [],
      error: "workmux executable not found",
    };

    const decoded = Schema.decodeUnknownSync(WorkmuxStatusResult)(raw);
    expect(decoded.available).toBe(false);
    expect(decoded.agents).toHaveLength(0);
    expect(decoded.error).toBe("workmux executable not found");
  });

  it("decodes WorkmuxPullSessionResult", () => {
    const raw = {
      projectId: "project-123",
      threadId: "thread-456",
      importedCount: 2,
    };

    const decoded = Schema.decodeUnknownSync(WorkmuxPullSessionResult)(raw);
    expect(decoded.projectId).toBe("project-123");
    expect(decoded.threadId).toBe("thread-456");
    expect(decoded.importedCount).toBe(2);
  });
});
