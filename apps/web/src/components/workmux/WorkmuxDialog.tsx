import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useAtomCommand } from "~/state/use-atom-command";
import type { EnvironmentId, WorkmuxAgent } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import {
  AlertCircleIcon,
  BotIcon,
  ClockIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FolderGit2Icon,
  Loader2Icon,
  RefreshCwIcon,
  TerminalIcon,
} from "lucide-react";
import { useCallback, useState } from "react";

import { cn } from "~/lib/utils";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { toastManager } from "~/components/ui/toast";
import { buildThreadRouteParams } from "~/threadRoutes";
import { useEnvironmentQuery } from "~/state/query";
import { workmuxCapture, workmuxPullSession, workmuxStatus } from "~/state/workmux";

function formatElapsedSeconds(totalSeconds: number | null): string {
  if (totalSeconds === null || totalSeconds < 0) return "";
  const seconds = Math.floor(totalSeconds);
  const minutes = Math.floor(seconds / 60);
  if (minutes === 0) return `${seconds}s`;
  const hours = Math.floor(minutes / 60);
  if (hours === 0) return `${minutes}m ${seconds % 60}s`;
  return `${hours}h ${minutes % 60}m`;
}

function StatusBadge({ status }: { readonly status: string }) {
  const normalized = status.toLowerCase().trim();
  if (normalized === "working") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-info/10 px-2 py-0.5 text-xs font-medium text-info">
        <span className="size-1.5 rounded-full bg-info animate-pulse" />
        Working 🤖
      </span>
    );
  }
  if (normalized === "done") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-success/10 px-2 py-0.5 text-xs font-medium text-success">
        <span className="size-1.5 rounded-full bg-success" />
        Done ✅
      </span>
    );
  }
  if (normalized === "waiting" || normalized.includes("input")) {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-warning/10 px-2 py-0.5 text-xs font-medium text-warning">
        <span className="size-1.5 rounded-full bg-warning" />
        Waiting 💬
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-muted/40 px-2 py-0.5 text-xs font-medium text-muted-foreground">
      <span className="size-1.5 rounded-full bg-muted-foreground/60" />
      {status || "Idle"}
    </span>
  );
}

function AgentKindBadge({ kind }: { readonly kind: string }) {
  const lower = kind.toLowerCase();
  const label =
    lower === "claude"
      ? "Claude Code"
      : lower === "agy"
        ? "Antigravity"
        : lower === "pi"
          ? "Pi"
          : kind;
  return (
    <span className="rounded bg-sidebar-muted/40 px-1.5 py-0.5 text-[11px] font-medium text-sidebar-foreground">
      {label}
    </span>
  );
}

interface WorkmuxDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId | null;
}

export function WorkmuxDialog({ open, onOpenChange, environmentId }: WorkmuxDialogProps) {
  const router = useRouter();
  const pullSession = useAtomCommand(workmuxPullSession);
  const captureCommand = useAtomCommand(workmuxCapture);

  const statusQuery = useEnvironmentQuery(
    environmentId ? workmuxStatus({ environmentId, input: {} }) : null,
  );

  const [pullingWorktree, setPullingWorktree] = useState<string | null>(null);
  const [pullingAll, setPullingAll] = useState(false);
  const [activeTerminalKey, setActiveTerminalKey] = useState<string | null>(null);
  const [terminalOutput, setTerminalOutput] = useState<string | null>(null);
  const [terminalLoading, setTerminalLoading] = useState(false);

  const agents: ReadonlyArray<WorkmuxAgent> = statusQuery.data?.agents ?? [];
  const isAvailable = statusQuery.data?.available ?? false;
  const statusError = statusQuery.data?.error ?? statusQuery.error;

  const handlePullSession = useCallback(
    async (agent: WorkmuxAgent) => {
      if (!environmentId) return;
      setPullingWorktree(agent.worktree);
      try {
        const res = await pullSession({
          environmentId,
          input: {
            worktree: agent.worktree,
            workdir: agent.workdir,
            project: agent.project,
            agentKind: agent.agentKind,
            title: agent.title,
          },
        });

        if (res._tag === "Success") {
          toastManager.add({
            type: "success",
            title: "Pulled workmux session",
            description: `Imported session for ${agent.worktree}`,
          });
          onOpenChange(false);

          if (res.value.threadId) {
            await router.navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(scopeThreadRef(environmentId, res.value.threadId)),
            });
          }
        } else {
          toastManager.add({
            type: "error",
            title: "Failed to pull session",
            description: "Could not import workmux session",
          });
        }
      } catch (err) {
        toastManager.add({
          type: "error",
          title: "Failed to pull session",
          description: err instanceof Error ? err.message : "Unexpected error",
        });
      } finally {
        setPullingWorktree(null);
      }
    },
    [environmentId, onOpenChange, pullSession, router],
  );

  const handlePullAll = useCallback(async () => {
    if (!environmentId || agents.length === 0) return;
    setPullingAll(true);
    let successCount = 0;
    try {
      for (const agent of agents) {
        const res = await pullSession({
          environmentId,
          input: {
            worktree: agent.worktree,
            workdir: agent.workdir,
            project: agent.project,
            agentKind: agent.agentKind,
            title: agent.title,
          },
        });
        if (res._tag === "Success") {
          successCount += 1;
        }
      }
      toastManager.add({
        type: "success",
        title: "Workmux sessions imported",
        description: `Successfully pulled ${successCount} session${successCount === 1 ? "" : "s"}.`,
      });
      onOpenChange(false);
    } finally {
      setPullingAll(false);
    }
  }, [agents, environmentId, onOpenChange, pullSession]);

  const handleToggleTerminal = useCallback(
    async (agent: WorkmuxAgent) => {
      const key = agent.paneId ?? agent.worktree;
      if (activeTerminalKey === key) {
        setActiveTerminalKey(null);
        setTerminalOutput(null);
        return;
      }

      if (!environmentId) return;
      setActiveTerminalKey(key);
      setTerminalLoading(true);
      try {
        const res = await captureCommand({
          environmentId,
          input: {
            paneId: agent.paneId,
            worktree: agent.worktree,
            lines: 100,
          },
        });
        if (res._tag === "Success") {
          setTerminalOutput(res.value.output);
        } else {
          setTerminalOutput("Failed to capture terminal output.");
        }
      } catch (err) {
        setTerminalOutput(err instanceof Error ? err.message : "Error capturing terminal.");
      } finally {
        setTerminalLoading(false);
      }
    },
    [activeTerminalKey, captureCommand, environmentId],
  );

  const activeWorkingCount = agents.filter((a) => a.status.toLowerCase() === "working").length;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-3xl sm:max-w-3xl">
        <DialogHeader>
          <div className="flex items-center justify-between gap-2 pr-6">
            <div className="flex items-center gap-2">
              <TerminalIcon className="size-5 text-info" />
              <DialogTitle>Workmux Agents</DialogTitle>
              {agents.length > 0 ? (
                <span className="rounded-full bg-sidebar-muted/50 px-2 py-0.5 text-xs font-mono text-muted-foreground">
                  {agents.length} agent{agents.length === 1 ? "" : "s"}
                </span>
              ) : null}
              {activeWorkingCount > 0 ? (
                <span className="rounded-full bg-info/10 px-2 py-0.5 text-xs font-medium text-info">
                  {activeWorkingCount} active
                </span>
              ) : null}
            </div>

            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={statusQuery.isPending}
                onClick={() => statusQuery.refresh()}
                className="gap-1.5"
                title="Refresh Workmux status"
              >
                <RefreshCwIcon
                  className={cn("size-3.5", statusQuery.isPending && "animate-spin")}
                />
                Refresh
              </Button>
              {agents.length > 0 ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={pullingAll}
                  onClick={handlePullAll}
                  className="gap-1.5"
                >
                  {pullingAll ? (
                    <Loader2Icon className="size-3.5 animate-spin" />
                  ) : (
                    <DownloadIcon className="size-3.5" />
                  )}
                  Pull All
                </Button>
              ) : null}
            </div>
          </div>
          <DialogDescription>
            View live workmux agents running across worktrees and pull their sessions into T3 Code.
          </DialogDescription>
        </DialogHeader>

        <DialogPanel className="p-4" scrollFade={false}>
          {!isAvailable ? (
            <div className="flex flex-col items-center justify-center p-8 text-center text-muted-foreground">
              <AlertCircleIcon className="size-8 text-warning/80 mb-2" />
              <p className="text-sm font-medium text-foreground">Workmux not available</p>
              <p className="text-xs text-muted-foreground max-w-md mt-1">
                {statusError ??
                  "Make sure workmux is installed and available in your PATH or ~/.local/bin."}
              </p>
            </div>
          ) : agents.length === 0 ? (
            <div className="flex flex-col items-center justify-center p-8 text-center text-muted-foreground">
              <BotIcon className="size-8 text-muted-foreground/60 mb-2" />
              <p className="text-sm font-medium text-foreground">No active workmux agents</p>
              <p className="text-xs text-muted-foreground max-w-md mt-1">
                Launch an agent in workmux to see it appear here.
              </p>
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              {agents.map((agent) => {
                const isPulling = pullingWorktree === agent.worktree;
                const isTerminalActive = activeTerminalKey === (agent.paneId ?? agent.worktree);
                const isAlreadyImported = agent.existingProjectId !== null;

                return (
                  <div
                    key={`${agent.workdir}-${agent.worktree}`}
                    className="flex flex-col rounded-lg border border-border/60 bg-card/50 p-3.5 transition-colors hover:border-border"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex flex-col gap-1 min-w-0 flex-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <StatusBadge status={agent.status} />
                          <AgentKindBadge kind={agent.agentKind} />
                          <span className="font-semibold text-sm text-foreground truncate">
                            {agent.worktree}
                          </span>
                          {agent.project ? (
                            <span className="text-xs text-muted-foreground">
                              in{" "}
                              <span className="font-medium text-foreground/80">
                                {agent.project}
                              </span>
                            </span>
                          ) : null}
                          <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                            <FolderGit2Icon className="size-3" />
                            {agent.branch}
                          </span>
                        </div>

                        {agent.title ? (
                          <p className="text-xs text-foreground/90 font-medium line-clamp-2 mt-0.5">
                            {agent.title}
                          </p>
                        ) : null}

                        <div className="flex items-center gap-3 text-[11px] text-muted-foreground mt-1">
                          <span className="truncate font-mono text-[10px] opacity-75">
                            {agent.workdir}
                          </span>
                          {agent.elapsedSecs !== null ? (
                            <span className="inline-flex items-center gap-1 shrink-0">
                              <ClockIcon className="size-3" />
                              {formatElapsedSeconds(agent.elapsedSecs)}
                            </span>
                          ) : null}
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() => handleToggleTerminal(agent)}
                          className="gap-1 text-xs"
                        >
                          <TerminalIcon className="size-3.5" />
                          {isTerminalActive ? "Hide" : "Terminal"}
                        </Button>

                        <Button
                          type="button"
                          size="sm"
                          variant={isAlreadyImported ? "secondary" : "default"}
                          disabled={isPulling || pullingAll}
                          onClick={() => handlePullSession(agent)}
                          className="gap-1.5 text-xs"
                        >
                          {isPulling ? (
                            <Loader2Icon className="size-3.5 animate-spin" />
                          ) : isAlreadyImported ? (
                            <ExternalLinkIcon className="size-3.5" />
                          ) : (
                            <DownloadIcon className="size-3.5" />
                          )}
                          {isAlreadyImported ? "Open in T3" : "Pull Session"}
                        </Button>
                      </div>
                    </div>

                    {isTerminalActive ? (
                      <div className="mt-3 rounded border border-border/70 bg-black/90 p-2.5 font-mono text-xs text-emerald-400">
                        {terminalLoading ? (
                          <div className="flex items-center gap-2 py-4 justify-center text-muted-foreground">
                            <Loader2Icon className="size-4 animate-spin" />
                            Capturing pane output...
                          </div>
                        ) : terminalOutput ? (
                          <pre className="whitespace-pre-wrap overflow-x-auto max-h-56 leading-relaxed select-text">
                            {terminalOutput}
                          </pre>
                        ) : (
                          <p className="text-muted-foreground italic">
                            No terminal output captured.
                          </p>
                        )}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
