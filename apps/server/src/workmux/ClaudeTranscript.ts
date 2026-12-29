import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { field, text } from "../orchestration-v2/unknownField.ts";
import { claudeUserText } from "../project/AgentSessionScanner.ts";

const READ_CHUNK_BYTES = 1024 * 1024;
const NEWLINE = 10;
/** Commands and `!` lines name no prompt source. Some start a turn (skills); others answer locally. */
const LOCAL_INPUT = /^<(?:command-name|command-message|bash-input)>/;

const decodeJsonLine = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/** What a line of an interactive Claude transcript means to someone following its turns. */
export type ClaudeTranscriptEvent =
  | {
      readonly type: "prompt";
      readonly uuid: string;
      readonly text: string;
      /** False for Claude's own prompts, such as a finished task. */
      readonly human: boolean;
      /** Opens a turn only if a reply follows: a command can answer locally, a notice be ignored. */
      readonly tentative: boolean;
    }
  | {
      /** Joined the running turn. */
      readonly type: "steer";
      readonly uuid: string;
      readonly text: string;
      readonly human: boolean;
    }
  | {
      readonly type: "frame";
      readonly message: SDKMessage;
      readonly role: "assistant" | "tool_result" | "system";
      readonly text: string;
      readonly usage: unknown;
      readonly failed: boolean;
    }
  | { readonly type: "interrupted" }
  | { readonly type: "turn_ended" };

export interface ClaudeTranscriptLine {
  readonly event: ClaudeTranscriptEvent;
  /** Byte offsets of the line and of the one after it. */
  readonly start: number;
  readonly end: number;
}

const contentText = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block) => (field(block, "type") === "text" ? [text(field(block, "text")) ?? ""] : []))
    .join("\n");
};

/** Claude's input box changes whitespace (tabs, trailing newlines), so prompts match without it. */
export const comparablePrompt = (prompt: string): string => prompt.replace(/\s+/g, " ").trim();

/** A prompt as the user wrote it, without the markup Claude stores commands and pastes in. */
const typedText = (prompt: string) =>
  claudeUserText(prompt.replace(/<\/?pasted_content(?:\s[^>]*)?>/g, "")).text;

const asFrame = (frame: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(frame).filter(([, value]) => value !== undefined),
  ) as unknown as SDKMessage;

export function parseClaudeTranscriptLine(line: string): ClaudeTranscriptEvent | null {
  const entry = Option.getOrUndefined(decodeJsonLine(line));
  // Subagents write their own files; older versions kept them here as sidechains.
  if (entry === undefined || field(entry, "isSidechain") === true) return null;
  const type = text(field(entry, "type"));
  const uuid = text(field(entry, "uuid"));
  // T3's own Claude can have run earlier turns of the session, which their runs already show.
  if (uuid === undefined || (field(entry, "entrypoint") ?? "cli") !== "cli") return null;
  const session_id = text(field(entry, "sessionId")) ?? "";

  if (type === "assistant") {
    const message = field(entry, "message");
    const failed = field(entry, "isApiErrorMessage") === true;
    return {
      type: "frame",
      role: "assistant",
      text: contentText(field(message, "content")),
      usage: field(message, "usage"),
      failed,
      message: asFrame({
        type: "assistant",
        message,
        parent_tool_use_id: null,
        error: failed ? field(entry, "error") : undefined,
        uuid,
        session_id,
      }),
    };
  }

  if (type === "user") {
    const message = field(entry, "message");
    const content = field(message, "content");
    if (Array.isArray(content) && content.some((block) => field(block, "type") === "tool_result")) {
      return {
        type: "frame",
        role: "tool_result",
        text: "",
        usage: undefined,
        failed: false,
        message: asFrame({
          type: "user",
          message,
          parent_tool_use_id: null,
          tool_use_result: field(entry, "toolUseResult"),
          uuid,
          session_id,
        }),
      };
    }
    const prompt = contentText(content);
    if (text(field(entry, "promptSource")) === undefined) {
      if (prompt.startsWith("[Request interrupted by user")) return { type: "interrupted" };
      return LOCAL_INPUT.test(prompt)
        ? { type: "prompt", uuid, text: typedText(prompt), human: true, tentative: true }
        : null;
    }
    const human = field(field(entry, "origin"), "kind") === "human";
    return {
      type: "prompt",
      uuid,
      text: human ? typedText(prompt) : prompt,
      human,
      tentative: !human,
    };
  }

  if (type === "attachment") {
    const attachment = field(entry, "attachment");
    if (field(attachment, "type") !== "queued_command") return null;
    const human =
      field(attachment, "commandMode") === "prompt" &&
      (field(field(attachment, "origin"), "kind") ?? "human") === "human";
    const prompt = contentText(field(attachment, "prompt"));
    return { type: "steer", uuid, text: human ? typedText(prompt) : prompt, human };
  }

  if (type === "system") {
    const subtype = text(field(entry, "subtype"));
    if (subtype === "turn_duration") return { type: "turn_ended" };
    if (subtype === "compact_boundary") {
      const metadata = field(entry, "compactMetadata");
      return {
        type: "frame",
        role: "system",
        text: "",
        usage: undefined,
        failed: false,
        message: asFrame({
          type: "system",
          subtype,
          compact_metadata: {
            trigger: field(metadata, "trigger") ?? "manual",
            pre_tokens: field(metadata, "preTokens") ?? 0,
            post_tokens: field(metadata, "postTokens"),
          },
          uuid,
          session_id,
        }),
      };
    }
  }
  return null;
}

/**
 * Reads the complete lines from `offset` on. `onLine` sees every line, in order, and stops the read
 * by returning false. Returns the offset after the last line it took. Untraced: followers poll it.
 */
export const readClaudeTranscript = Effect.fnUntraced(function* (
  filePath: string,
  offset: number,
  onLine: (line: string, start: number, end: number) => boolean | void,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fileSystem.open(filePath, { flag: "r" });
      yield* file.seek(BigInt(offset), "start");
      let position = offset;
      let pending: Array<Uint8Array> = [];
      while (true) {
        const chunk = yield* file.readAlloc(READ_CHUNK_BYTES);
        if (Option.isNone(chunk)) return position;
        let start = 0;
        while (start < chunk.value.byteLength) {
          const newline = chunk.value.indexOf(NEWLINE, start);
          if (newline === -1) {
            pending.push(chunk.value.slice(start));
            break;
          }
          const bytes = Buffer.concat([...pending, chunk.value.subarray(start, newline)]);
          pending = [];
          const end = position + bytes.byteLength + 1;
          const lineStart = position;
          position = end;
          start = newline + 1;
          if (onLine(bytes.toString("utf8"), lineStart, end) === false) return position;
        }
      }
    }),
  );
});

export const readClaudeTranscriptEvents = Effect.fnUntraced(function* (
  filePath: string,
  offset: number,
) {
  const lines: Array<ClaudeTranscriptLine> = [];
  const end = yield* readClaudeTranscript(filePath, offset, (line, start, lineEnd) => {
    const event = parseClaudeTranscriptLine(line);
    if (event !== null) lines.push({ event, start, end: lineEnd });
  });
  return { lines, end };
});

type ClaudeInput = ClaudeTranscriptLine & {
  readonly event: Extract<ClaudeTranscriptEvent, { readonly type: "prompt" | "steer" }>;
};

/**
 * The inputs that opened or joined turns in consecutive lines. `inTurn` says whether a turn is open
 * before the first line, and in the result after the last. `undecidedAt` is where a tentative
 * prompt starts that nothing has followed yet.
 */
export function claudeTurnInputs(lines: ReadonlyArray<ClaudeTranscriptLine>, inTurnBefore = false) {
  const inputs: Array<ClaudeInput> = [];
  let inTurn = inTurnBefore;
  let undecided: ClaudeInput | undefined;
  for (const line of lines) {
    const { event } = line;
    if (event.type === "prompt") {
      if (event.tentative) {
        if (!inTurn) undecided = { ...line, event };
        continue;
      }
      undecided = undefined;
      inputs.push({ ...line, event });
      inTurn = true;
    } else if (event.type === "steer") {
      inputs.push({ ...line, event });
    } else if (event.type === "frame") {
      if (undecided === undefined || event.role !== "assistant") continue;
      inputs.push(undecided);
      undecided = undefined;
      inTurn = true;
    } else {
      undecided = undefined;
      inTurn = false;
    }
  }
  return { inputs, inTurn, undecidedAt: undecided?.start };
}
