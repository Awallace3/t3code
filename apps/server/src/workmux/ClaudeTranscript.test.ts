import { assert, it } from "@effect/vitest";

import { claudeTurnInputs, parseClaudeTranscriptLine } from "./ClaudeTranscript.ts";

const human = { promptSource: "typed", origin: { kind: "human" } };
const user = (uuid: string, content: string, fields: object = {}) => ({
  type: "user",
  uuid,
  message: { role: "user", content },
  ...fields,
});
const reply = { type: "assistant", uuid: "a", message: { role: "assistant", content: [] } };
const turnEnd = { type: "system", subtype: "turn_duration", uuid: "e" };

const inputsOf = (records: ReadonlyArray<object>, inTurn = false) => {
  const lines = records.flatMap((record, index) => {
    const event = parseClaudeTranscriptLine(JSON.stringify(record));
    return event === null ? [] : [{ event, start: index, end: index + 1 }];
  });
  const result = claudeTurnInputs(lines, inTurn);
  return { ...result, inputs: result.inputs.map(({ event }) => event.text) };
};

it("starts turns only for what Claude answered, and skips the turns T3 ran itself", () => {
  const notice = user("n", "<task-notification>done</task-notification>", {
    promptSource: "system",
    origin: { kind: "task-notification" },
  });
  const model = user("m", "<command-name>/model</command-name>\n<command-args></command-args>");
  assert.deepStrictEqual(
    inputsOf([
      user("t3", "From T3", { promptSource: "sdk", entrypoint: "t3-code" }),
      { ...reply, entrypoint: "t3-code" },
      model,
      user("p", '<pasted_content id="1">Long paste</pasted_content>', human),
      reply,
      turnEnd,
      user(
        "s",
        "<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>42</command-args>",
      ),
      reply,
      turnEnd,
      notice,
    ]),
    { inputs: ["Long paste", "/review 42"], inTurn: false, undecidedAt: 9 },
  );
  assert.deepStrictEqual(inputsOf([notice, reply]).inputs, [
    "<task-notification>done</task-notification>",
  ]);
  // Inside a running turn it is part of that turn.
  assert.deepStrictEqual(inputsOf([notice, reply, turnEnd], true), {
    inputs: [],
    inTurn: false,
    undecidedAt: undefined,
  });
});
