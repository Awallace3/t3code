import type { PiRpcRecord } from "@t3tools/provider-pi/server/pane";

import { field, text } from "../orchestration-v2/unknownField.ts";

const blocks = (content: unknown): ReadonlyArray<unknown> =>
  Array.isArray(content) ? content : [];

const piMessageText = (content: unknown): string =>
  typeof content === "string"
    ? content
    : blocks(content)
        .flatMap((block) => (field(block, "type") === "text" ? [String(field(block, "text"))] : []))
        .join("");

export const piEntryRole = (entry: unknown): string | undefined =>
  field(entry, "type") === "message" ? text(field(field(entry, "message"), "role")) : undefined;

/** Whether Pi goes on by itself after an assistant message. */
export const piContinues = (entry: unknown): boolean =>
  field(field(entry, "message"), "stopReason") === "toolUse";

export interface PiInput {
  readonly event: {
    readonly type: "prompt" | "steer";
    readonly uuid: string;
    readonly text: string;
    /** False for messages extensions wake Pi with, such as a finished task. */
    readonly human: boolean;
  };
  /** Indexes of the entry and of the one after it. */
  readonly start: number;
  readonly end: number;
}

/**
 * The inputs that opened or joined turns in consecutive session entries, `from` being the index of
 * the first. `inTurn` and `undecidedAt` mean what they do in `claudeTurnInputs`.
 */
export function piTurnInputs(
  sessionId: string,
  entries: ReadonlyArray<unknown>,
  from: number,
  inTurnBefore = false,
) {
  const inputs: Array<PiInput> = [];
  let inTurn = inTurnBefore;
  let undecided: PiInput | undefined;
  for (const [offset, entry] of entries.entries()) {
    const start = from + offset;
    const input = (type: "prompt" | "steer", content: unknown, human: boolean): PiInput => ({
      event: {
        type,
        // Pi's entry ids are only unique within their session.
        uuid: `${sessionId}:${text(field(entry, "id")) ?? start}`,
        text:
          piMessageText(content) ||
          (blocks(content).some((block) => field(block, "type") === "image") ? "(image)" : ""),
        human,
      },
      start,
      end: start + 1,
    });
    const role = piEntryRole(entry);
    if (role === "user") {
      inputs.push(
        input(inTurn ? "steer" : "prompt", field(field(entry, "message"), "content"), true),
      );
      inTurn = true;
      undecided = undefined;
    } else if (role === "assistant") {
      if (undecided !== undefined) inputs.push(undecided);
      undecided = undefined;
      inTurn = piContinues(entry);
    } else if (field(entry, "type") === "custom_message" && !inTurn) {
      undecided ??= input("prompt", field(entry, "content"), false);
    }
  }
  return { inputs, inTurn, undecidedAt: undecided?.start };
}

/** The entries of the turn that starts at `start`, up to the next turn's prompt. */
export function piTurnEntries(entries: ReadonlyArray<unknown>, start: number) {
  let open = true;
  const next = entries.findIndex((entry, index) => {
    if (index <= start) return false;
    const role = piEntryRole(entry);
    if (role === "assistant") open = piContinues(entry);
    return role === "user" && !open;
  });
  return entries.slice(start, next === -1 ? undefined : next);
}

/** What Pi's RPC mode would have reported for an entry, for clients that did not see it happen. */
export function piEntryEvents(entry: unknown): ReadonlyArray<PiRpcRecord> {
  const type = field(entry, "type");
  if (type === "custom_message") {
    return [
      {
        type: "message_end",
        message: {
          role: "custom",
          display: field(entry, "display"),
          content: field(entry, "content"),
        },
      },
    ];
  }
  if (type === "compaction") {
    return [
      { type: "compaction_start" },
      {
        type: "compaction_end",
        result: { summary: field(entry, "summary"), tokensBefore: field(entry, "tokensBefore") },
      },
    ];
  }
  const message = field(entry, "message");
  switch (piEntryRole(entry)) {
    case "user":
      return [{ type: "message_start", message: { role: "user" } }];
    case "assistant": {
      const content = blocks(field(message, "content"));
      return [
        { type: "message_start", message: { role: "assistant" } },
        ...content.flatMap((block, contentIndex): ReadonlyArray<PiRpcRecord> => {
          const kind = field(block, "type");
          if (kind !== "text" && kind !== "thinking") return [];
          const assistantMessageEvent = {
            type: `${kind}_end`,
            contentIndex,
            content: field(block, kind),
          };
          return [{ type: "message_update", assistantMessageEvent }];
        }),
        { type: "message_end", message: message as PiRpcRecord },
        ...content.flatMap((block): ReadonlyArray<PiRpcRecord> =>
          field(block, "type") === "toolCall"
            ? [
                {
                  type: "tool_execution_start",
                  toolCallId: field(block, "id"),
                  toolName: field(block, "name"),
                  args: field(block, "arguments"),
                },
              ]
            : [],
        ),
      ];
    }
    case "toolResult":
      return [
        {
          type: "tool_execution_end",
          toolCallId: field(message, "toolCallId"),
          toolName: field(message, "toolName"),
          result: { content: field(message, "content"), details: field(message, "details") },
          isError: field(message, "isError"),
        },
      ];
    default:
      return [];
  }
}
