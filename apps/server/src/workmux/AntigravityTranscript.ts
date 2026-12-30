import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { field, text } from "../orchestration-v2/unknownField.ts";
import { readTranscriptLines } from "./ClaudeTranscript.ts";

const decodeJsonLine = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
/** agy adds the time, open files and skills after the user's words. */
const USER_REQUEST = /^<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/;

/** What a line of agy's `transcript_full.jsonl` means to someone following its turns. */
export type AntigravityEvent =
  | { readonly type: "input"; readonly text: string }
  /** agy wakes itself, such as for a finished command. Opens a turn only if a reply follows. */
  | { readonly type: "wake"; readonly text: string }
  | {
      readonly type: "reply";
      readonly text: string;
      /**
       * `open` before tool calls. An `empty` reply is not the last one: agy retries, or runs out of
       * retries without another record.
       */
      readonly outcome: "open" | "final" | "empty" | "interrupted";
    }
  | { readonly type: "result"; readonly interrupted: boolean }
  | { readonly type: "error"; readonly text: string }
  | { readonly type: "compacted" };

export interface AntigravityLine {
  readonly event: AntigravityEvent;
  readonly record: unknown;
  /** Byte offsets of the line and of the one after it. */
  readonly start: number;
  readonly end: number;
}

export interface AntigravityInput {
  readonly event: {
    readonly type: "prompt" | "steer";
    readonly uuid: string;
    readonly text: string;
    readonly human: boolean;
  };
  readonly start: number;
  readonly end: number;
}

const isCanceled = (record: unknown) => field(record, "status") === "CANCELED";

function parseRecord(record: unknown): AntigravityEvent | null {
  const content = text(field(record, "content")) ?? "";
  switch (field(record, "type")) {
    case "USER_INPUT":
      return { type: "input", text: (USER_REQUEST.exec(content)?.[1] ?? content).trim() };
    case "SYSTEM_MESSAGE":
      return { type: "wake", text: content };
    case "PLANNER_RESPONSE": {
      const calls = field(record, "tool_calls");
      const outcome = isCanceled(record)
        ? "interrupted"
        : Array.isArray(calls) && calls.length > 0
          ? "open"
          : content === "" || field(record, "status") !== "DONE"
            ? "empty"
            : "final";
      return { type: "reply", text: content, outcome };
    }
    case "GENERIC":
      return { type: "result", interrupted: isCanceled(record) };
    case "ERROR_MESSAGE":
      return { type: "error", text: text(field(record, "error")) ?? content };
    case "CHECKPOINT":
      return { type: "compacted" };
    default:
      return null;
  }
}

/** Untraced: followers poll it. */
export const readAntigravityTranscript = Effect.fnUntraced(function* (
  filePath: string,
  offset: number,
) {
  const lines: Array<AntigravityLine> = [];
  const end = yield* readTranscriptLines(filePath, offset, (line, start, lineEnd) => {
    const record = Option.getOrUndefined(decodeJsonLine(line));
    const event = parseRecord(record);
    if (event !== null) lines.push({ event, record, start, end: lineEnd });
  });
  return { lines, end };
});

/**
 * The inputs that opened or joined turns in consecutive lines. `inTurn` and `undecidedAt` mean what
 * they do in `claudeTurnInputs`.
 */
export function antigravityTurnInputs(
  sessionId: string,
  lines: ReadonlyArray<AntigravityLine>,
  inTurnBefore = false,
) {
  const inputs: Array<AntigravityInput> = [];
  let inTurn = inTurnBefore;
  let undecided: AntigravityInput | undefined;
  for (const { event, start, end } of lines) {
    const input = (type: "prompt" | "steer", human: boolean): AntigravityInput => ({
      // A line's place is its only id: rewinding the conversation reuses step numbers.
      event: {
        type,
        uuid: `${sessionId}:${start}`,
        text: "text" in event ? event.text : "",
        human,
      },
      start,
      end,
    });
    if (event.type === "input") {
      inputs.push(input(inTurn ? "steer" : "prompt", true));
      inTurn = true;
      undecided = undefined;
    } else if (event.type === "wake") {
      if (!inTurn) undecided ??= input("prompt", false);
    } else if (event.type === "reply") {
      if (undecided !== undefined) inputs.push(undecided);
      undecided = undefined;
      inTurn = event.outcome === "open" || event.outcome === "empty";
    } else if (event.type === "result" && event.interrupted) {
      inTurn = false;
    }
  }
  return { inputs, inTurn, undecidedAt: undecided?.start };
}

/** The conversation as it was before `end`, for the thread's history. */
export const antigravityMessages = (lines: ReadonlyArray<AntigravityLine>, end: number) =>
  lines.flatMap(({ event, record, start }) => {
    if (start >= end || (event.type !== "input" && event.type !== "reply") || event.text === "") {
      return [];
    }
    return [
      {
        role: event.type === "input" ? ("user" as const) : ("assistant" as const),
        text: event.text,
        createdAt: text(field(record, "created_at")),
      },
    ];
  });
