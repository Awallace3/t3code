# Workmux sessions

If you run Claude Code, Pi or the Antigravity CLI (`agy`) in tmux with [workmux](https://github.com/raine/workmux), T3 Code can show those sessions as threads. The agent keeps running in your terminal, and you can use either place.

## Turn it on

Turn on **Settings → Maintenance → Workmux sessions as threads** on the machine where workmux runs. Workmux has to know which agent runs in each pane, so run `workmux setup` once if you have not installed its hooks.

For Pi, also do this:

1. Turn on Pi in **Settings → Providers**.
2. In each Pi that is already open, run `/reload`. New ones need nothing. If Pi or its extensions were updated after that Pi started, quit it and open the session again with `pi --resume` instead: reloading an outdated Pi can make its next replies fail. Either way, wait for its background tasks to finish first.

For Antigravity, turn it on in **Settings → Providers**. Its sessions show up on Linux only.

For Pi, T3 Code adds an extension, `t3code-pane.ts`, to the `extensions` folder of Pi's config directory. Pi has no other way to share a session that is open in a terminal. Turning the setting off removes it.

Each live pane that has had a prompt becomes a thread, with its earlier messages. T3 Code adds the Git repository as a project if it is not one yet. Sessions in a workmux worktree join the main repository's project. Outside a Git repository, a session shows up only if its folder is already a project.

## What you can do

- Prompts you type in the terminal appear in the thread within a few seconds, with the agent's tool calls and replies.
- Messages you send from T3 Code go to the agent in the pane. This includes messages sent while it is working, and **Stop**.
- When the agent quits in the pane, keep chatting in the thread: T3 Code resumes the session itself. Run `claude --resume` or `pi --resume` in a workmux pane to move it back to the terminal. This also works for threads you started in T3 Code.
- When Antigravity quits in the pane, T3 Code cannot open its session. It answers your next message in a new session that starts with the thread's history, and the thread stays separate from the terminal from then on. To keep using the session in both places, reopen it with `agy --conversation=<id>` before you send anything from T3 Code. T3 Code has [its own Antigravity sign-in](./providers-antigravity.md), apart from the terminal's.

## What stays in the terminal

- **Permission prompts, questions and other dialogs.** Answer them in the terminal. When Claude or Antigravity waits for an answer there, the thread says so, and messages you send meanwhile are refused, not queued.
- **Model, thinking level and permission mode.** The agent in the pane keeps its own, whatever the thread's pickers say.
- **Images and files for Claude and Antigravity.** Paste them into the terminal instead. Images you send to Pi from T3 Code work.
- **Going back to an earlier message in Pi or Antigravity.** Quit Pi in the pane first. For Antigravity, use the terminal.

This works for sessions in tmux, on the machine that runs the T3 Code server. For another machine, run T3 Code there, turn the setting on, and [connect to it](./remote-access.md).
