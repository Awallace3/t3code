import { TerminalIcon } from "lucide-react";
import { SidebarMenuButton } from "~/components/ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { workmuxStatus } from "~/state/workmux";
import { openWorkmuxDialog } from "~/workmuxBus";

export function SidebarWorkmuxButton() {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const statusQuery = useEnvironmentQuery(
    primaryEnvironmentId ? workmuxStatus({ environmentId: primaryEnvironmentId, input: {} }) : null,
  );

  if (!statusQuery.data?.available) {
    return null;
  }

  const agents = statusQuery.data.agents;
  const count = agents.length;
  const workingCount = agents.filter((a) => a.status.toLowerCase() === "working").length;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <SidebarMenuButton
            size="icon"
            className="relative shrink-0 focus-visible:ring-offset-2 focus-visible:ring-offset-sidebar"
            onClick={openWorkmuxDialog}
            type="button"
            aria-label="Workmux agents"
          />
        }
      >
        <TerminalIcon className="size-4" />
        {count > 0 ? (
          <span
            className={cn(
              "absolute -right-0.5 -top-0.5 flex size-3.5 items-center justify-center rounded-full text-[9px] font-bold text-white",
              workingCount > 0 ? "bg-info animate-pulse" : "bg-muted-foreground/80",
            )}
          >
            {count > 9 ? "9+" : count}
          </span>
        ) : null}
        <span
          className="pointer-events-none absolute left-1/2 top-1/2 size-[max(100%,3rem)] -translate-1/2 pointer-fine:hidden"
          aria-hidden="true"
        />
      </TooltipTrigger>
      <TooltipPopup side="right">
        {count === 0
          ? "Workmux agents"
          : `${count} Workmux agent${count === 1 ? "" : "s"}${
              workingCount > 0 ? ` (${workingCount} working)` : ""
            }`}
      </TooltipPopup>
    </Tooltip>
  );
}

export function SidebarWorkmuxUtilityItem({
  renderItem,
}: {
  readonly renderItem: (props: {
    readonly icon: React.ReactNode;
    readonly label: string;
    readonly onClick: () => void;
  }) => React.ReactNode;
}) {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const statusQuery = useEnvironmentQuery(
    primaryEnvironmentId ? workmuxStatus({ environmentId: primaryEnvironmentId, input: {} }) : null,
  );

  if (!statusQuery.data?.available) {
    return null;
  }

  const agents = statusQuery.data.agents;
  const count = agents.length;
  const workingCount = agents.filter((a) => a.status.toLowerCase() === "working").length;

  return renderItem({
    icon: (
      <div className="relative">
        <TerminalIcon />
        {count > 0 ? (
          <span
            className={cn(
              "absolute -right-1 -top-1 flex size-3 items-center justify-center rounded-full text-[8px] font-bold text-white",
              workingCount > 0 ? "bg-info animate-pulse" : "bg-muted-foreground/80",
            )}
          >
            {count > 9 ? "9+" : count}
          </span>
        ) : null}
      </div>
    ),
    label:
      count === 0
        ? "Workmux agents"
        : `Workmux (${count} agent${count === 1 ? "" : "s"}${
            workingCount > 0 ? `, ${workingCount} working` : ""
          })`,
    onClick: openWorkmuxDialog,
  });
}
