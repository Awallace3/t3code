import * as Schema from "effect/Schema";
import { NonNegativeInt, ProjectId, ThreadId } from "./baseSchemas.ts";

export const WorkmuxAgent = Schema.Struct({
  worktree: Schema.String,
  branch: Schema.String,
  project: Schema.NullOr(Schema.String),
  projectPath: Schema.NullOr(Schema.String),
  workdir: Schema.String,
  agentKind: Schema.String,
  status: Schema.String,
  elapsedSecs: Schema.NullOr(Schema.Number),
  title: Schema.String,
  paneId: Schema.NullOr(Schema.String),
  session: Schema.NullOr(Schema.String),
  windowName: Schema.NullOr(Schema.String),
  updatedTs: Schema.NullOr(Schema.Number),
  existingProjectId: Schema.NullOr(ProjectId),
  existingThreadId: Schema.NullOr(ThreadId),
});
export type WorkmuxAgent = typeof WorkmuxAgent.Type;

export const WorkmuxStatusInput = Schema.Struct({});
export type WorkmuxStatusInput = typeof WorkmuxStatusInput.Type;

export const WorkmuxStatusResult = Schema.Struct({
  available: Schema.Boolean,
  agents: Schema.Array(WorkmuxAgent),
  error: Schema.NullOr(Schema.String),
});
export type WorkmuxStatusResult = typeof WorkmuxStatusResult.Type;

export const WorkmuxCaptureInput = Schema.Struct({
  paneId: Schema.optional(Schema.NullOr(Schema.String)),
  worktree: Schema.optional(Schema.NullOr(Schema.String)),
  lines: Schema.optional(Schema.Number),
});
export type WorkmuxCaptureInput = typeof WorkmuxCaptureInput.Type;

export const WorkmuxCaptureResult = Schema.Struct({
  output: Schema.String,
});
export type WorkmuxCaptureResult = typeof WorkmuxCaptureResult.Type;

export const WorkmuxPullSessionInput = Schema.Struct({
  worktree: Schema.String,
  workdir: Schema.String,
  project: Schema.NullOr(Schema.String),
  agentKind: Schema.String,
  title: Schema.optional(Schema.String),
});
export type WorkmuxPullSessionInput = typeof WorkmuxPullSessionInput.Type;

export const WorkmuxPullSessionResult = Schema.Struct({
  projectId: ProjectId,
  threadId: Schema.NullOr(ThreadId),
  importedCount: NonNegativeInt,
});
export type WorkmuxPullSessionResult = typeof WorkmuxPullSessionResult.Type;

export class WorkmuxError extends Schema.TaggedError<WorkmuxError>()("WorkmuxError", {
  operation: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return `Workmux operation '${this.operation}' failed: ${this.detail}`;
  }
}
