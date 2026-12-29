// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, t3code/no-global-process-runtime -- Pi runs this extension in its own Node process without Effect.
/**
 * Lets T3 Code follow and prompt this Pi from outside its terminal.
 *
 * Installed by T3 Code while "Workmux sessions as threads" is on, and removed when it is turned off.
 * Pi in tmux listens on a socket in its own config directory that only this user can open.
 */
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

const PROTOCOL = 1;
const PROMPT_START_TIMEOUT_MS = 30_000;
const MAX_REMEMBERED_INPUTS = 20;
/** A client this far behind has stopped reading. */
const MAX_CLIENT_BACKLOG_BYTES = 256 * 1024 * 1024;

type Message = Record<string, unknown>;
type Reply = (result: { readonly data?: unknown; readonly error?: string }) => void;
type Content = Exclude<Parameters<ExtensionAPI["sendUserMessage"]>[0], string>;

const contentText = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.flatMap((part) => (part?.type === "text" ? [String(part.text)] : [])).join("")
      : "";

function openPane(pi: ExtensionAPI, ctx: ExtensionContext, tmux: { socket: string; pane: string }) {
  /** Each connected client, with the next session entry it wants or null if it follows nothing. */
  const clients = new Map<NodeNet.Socket, number | null>();
  const entries = (): ReadonlyArray<SessionEntry> => ctx.sessionManager.getEntries();

  // Which user messages came from T3 Code. Pi expands skills and templates in between, so a
  // message that nobody typed is taken for the oldest prompt still on its way.
  const sentPrompts: Array<string> = [];
  const typedPrompts: Array<string> = [];
  const messageOrigins: Array<boolean> = [];
  const sentEntryIds = new Set<string>();
  let scannedEntries = entries().length;

  const take = (prompts: Array<string>, text: string) => {
    const index = prompts.indexOf(text);
    if (index !== -1) prompts.splice(index, 1);
    return index !== -1;
  };

  let compacting = false;
  let starting: Array<Reply> = [];
  let settling: Array<Reply> = [];
  const answer = (replies: Array<Reply>, data: unknown) => {
    for (const reply of replies.splice(0)) reply({ data });
  };

  const write = (socket: NodeNet.Socket, message: Message) => {
    if (socket.writableLength > MAX_CLIENT_BACKLOG_BYTES) socket.destroy();
    else socket.write(`${JSON.stringify(message)}\n`);
  };

  const page = (all: ReadonlyArray<SessionEntry>, from: number) => {
    const slice = all.slice(from);
    return {
      from,
      entries: slice,
      sent: slice.flatMap((entry) => (sentEntryIds.has(entry.id) ? [entry.id] : [])),
    };
  };

  const scan = () => {
    const all = entries();
    for (const entry of all.slice(scannedEntries)) {
      if (entry.type !== "message" || entry.message.role !== "user") continue;
      if (messageOrigins.shift() === true) sentEntryIds.add(entry.id);
    }
    scannedEntries = all.length;
    return all;
  };

  /** Pi tells extensions about a message before it stores it, so entries follow with the next event. */
  const flush = () => {
    const all = scan();
    for (const [socket, next] of clients) {
      if (next === null || next >= all.length) continue;
      clients.set(socket, all.length);
      write(socket, { type: "entries", ...page(all, next) });
    }
  };

  const broadcast = (message: Message) => {
    for (const [socket, next] of clients) if (next !== null) write(socket, message);
  };

  const state = () => ({
    protocol: PROTOCOL,
    pid: process.pid,
    tmux,
    sessionId: ctx.sessionManager.getSessionId(),
    sessionFile: ctx.sessionManager.getSessionFile(),
    // Pi resumes a session from the directory it started in, not the one of this process.
    cwd: ctx.sessionManager.getHeader()?.cwd ?? ctx.cwd,
    entryCount: entries().length,
    leafId: ctx.sessionManager.getLeafId(),
    isStreaming: !ctx.isIdle(),
    model: ctx.model,
    thinkingLevel: pi.getThinkingLevel(),
    contextUsage: ctx.getContextUsage(),
  });

  const prompt = (request: Message, reply: Reply) => {
    if (compacting) {
      return reply({ error: "Cannot submit a prompt while compaction is in progress" });
    }
    const text = String(request.message ?? "");
    const images = Array.isArray(request.images) ? (request.images as Content) : [];
    const command = /^\/(\S+)/.exec(text)?.[1];
    const runsCommand = pi
      .getCommands()
      .some((candidate) => candidate.source === "extension" && candidate.name === command);
    const wasIdle = ctx.isIdle();
    if (!runsCommand) sentPrompts.push(text);
    pi.sendUserMessage([{ type: "text", text }, ...images], {
      deliverAs: "steer",
      expandPromptTemplates: true,
    });
    if (runsCommand) return reply({ data: { disposition: "handled" } });
    if (!wasIdle) return reply({ data: { disposition: "queued" } });
    // Pi reports a prompt it cannot start only in its own window.
    const giveUp = () => {
      if (!ctx.isIdle()) {
        timer = setTimeout(giveUp, PROMPT_START_TIMEOUT_MS);
        return;
      }
      starting = starting.filter((waiting) => waiting !== started);
      take(sentPrompts, text);
      reply({ error: "Pi did not start on this prompt. Check its terminal." });
    };
    let timer = setTimeout(giveUp, PROMPT_START_TIMEOUT_MS);
    const started: Reply = (result) => {
      clearTimeout(timer);
      reply(result);
    };
    starting.push(started);
  };

  const handle = (socket: NodeNet.Socket, request: Message) => {
    const reply: Reply = (result) =>
      write(socket, {
        id: request.id,
        type: "response",
        command: request.type,
        success: result.error === undefined,
        ...result,
      });
    switch (request.type) {
      case "get_state":
        return reply({ data: state() });
      case "get_entries": {
        const all = scan();
        const from =
          typeof request.since === "string"
            ? all.findIndex((entry) => entry.id === request.since) + 1
            : Number(request.from ?? 0);
        if (request.since !== undefined && from === 0) {
          return reply({ error: `Entry not found: ${String(request.since)}` });
        }
        return reply({ data: { ...page(all, from), state: state() } });
      }
      case "follow": {
        const all = scan();
        clients.set(socket, all.length);
        return reply({ data: { ...page(all, Number(request.from)), state: state() } });
      }
      case "get_commands":
        return reply({ data: { commands: pi.getCommands() } });
      case "get_branch":
        return reply({ data: { entries: ctx.sessionManager.getBranch() } });
      case "prompt":
        return prompt(request, reply);
      case "abort":
        // Like Escape, this puts prompts Pi has not read back into its editor.
        sentPrompts.length = 0;
        ctx.abort();
        if (ctx.isIdle()) return reply({});
        settling.push(reply);
        return;
      case "compact":
        return ctx.compact({
          ...(typeof request.customInstructions === "string"
            ? { customInstructions: request.customInstructions }
            : {}),
          onComplete: () => {
            flush();
            reply({});
          },
          onError: (error) => reply({ error: error.message }),
        });
      default:
        return reply({ error: "Not available while Pi runs in a terminal pane" });
    }
  };

  const directory = NodePath.join(getAgentDir(), "t3code");
  const socketPath = NodePath.join(directory, `${process.pid}.sock`);
  NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
  NodeFS.rmSync(socketPath, { force: true });
  const server = NodeNet.createServer((socket) => {
    let buffer = "";
    clients.set(socket, null);
    socket.setEncoding("utf8");
    socket.on("error", () => socket.destroy());
    socket.on("close", () => clients.delete(socket));
    socket.on("data", (chunk: string) => {
      const lines = (buffer + chunk).split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        try {
          handle(socket, JSON.parse(line) as Message);
        } catch {
          socket.destroy();
        }
      }
    });
  });
  // A path that is too long or a full disk must not break the terminal session.
  server.on("error", () => {});
  server.listen(socketPath);
  server.unref();

  return {
    flush,
    broadcast,
    onInput: (text: string, source: string) => {
      if (source === "extension" && sentPrompts.includes(text)) return;
      typedPrompts.push(text);
      if (typedPrompts.length > MAX_REMEMBERED_INPUTS) typedPrompts.shift();
    },
    onUserMessage: (content: unknown) => {
      const text = contentText(content);
      messageOrigins.push(
        take(sentPrompts, text) || (!take(typedPrompts, text) && sentPrompts.shift() !== undefined),
      );
    },
    onStarted: () => answer(starting, { disposition: "started" }),
    onSettled: () => answer(settling, undefined),
    setCompacting: (value: boolean) => {
      compacting = value;
    },
    close: () => {
      server.close();
      for (const socket of clients.keys()) socket.destroy();
      NodeFS.rmSync(socketPath, { force: true });
    },
  };
}

export default function t3Pane(pi: ExtensionAPI) {
  const [tmuxSocket] = (process.env.TMUX ?? "").split(",");
  const tmuxPane = process.env.TMUX_PANE;
  if (!tmuxSocket || !tmuxPane || process.platform === "win32") return;
  let pane: ReturnType<typeof openPane> | undefined;

  pi.on("session_start", (_event, ctx) => {
    pane?.close();
    pane = undefined;
    // Subagents load extensions too, and T3 Code's own Pi runs in RPC mode.
    if (!ctx.hasUI || ctx.mode !== "tui" || ctx.sessionManager.getSessionFile() === undefined)
      return;
    try {
      pane = openPane(pi, ctx, { socket: tmuxSocket, pane: tmuxPane });
    } catch (error) {
      ctx.ui.notify(`T3 Code cannot follow this session: ${String(error)}`, "warning");
    }
  });
  pi.on("session_shutdown", () => {
    pane?.close();
    pane = undefined;
  });

  pi.on("input", (event) => pane?.onInput(event.text, event.source));
  pi.on("agent_start", () => {
    pane?.flush();
    pane?.broadcast({ type: "agent_start" });
    pane?.onStarted();
  });
  pi.on("agent_settled", (event) => {
    pane?.setCompacting(false);
    pane?.flush();
    pane?.broadcast({ type: "agent_settled", aborted: event.aborted });
    pane?.onSettled();
  });
  pi.on("turn_start", () => pane?.flush());
  pi.on("turn_end", () => pane?.flush());
  pi.on("agent_end", () => pane?.flush());
  pi.on("message_start", (event) => {
    pane?.flush();
    if (event.message.role === "user") pane?.onUserMessage(event.message.content);
    if (event.message.role === "assistant") {
      pane?.broadcast({ type: "message_start", message: { role: "assistant" } });
    }
  });
  pi.on("message_update", (event) => {
    if (event.message.role !== "assistant") return;
    // The shape of Pi's RPC mode, which leaves the growing message out of each delta.
    const { partial, ...delta } =
      event.assistantMessageEvent as typeof event.assistantMessageEvent & {
        readonly partial?: typeof event.message;
      };
    const block =
      delta.type === "toolcall_start" ? partial?.content[delta.contentIndex] : undefined;
    pane?.broadcast({
      type: "message_update",
      usage: event.message.usage,
      assistantMessageEvent:
        block?.type === "toolCall" ? { ...delta, id: block.id, toolName: block.name } : delta,
    });
  });
  pi.on("tool_execution_start", (event) => {
    pane?.flush();
    pane?.broadcast({ ...event });
  });
  pi.on("tool_execution_update", (event) => pane?.broadcast({ ...event }));
  pi.on("tool_execution_end", (event) => pane?.broadcast({ ...event }));
  pi.on("session_before_compact", () => pane?.setCompacting(true));
  pi.on("session_compact", () => {
    pane?.setCompacting(false);
    pane?.flush();
  });
  pi.on("session_compact_failed", () => pane?.setCompacting(false));
}
