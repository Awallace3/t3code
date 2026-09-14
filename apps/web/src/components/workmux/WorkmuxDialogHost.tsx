import { useEffect, useState } from "react";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { onOpenWorkmuxDialog } from "~/workmuxBus";
import { WorkmuxDialog } from "./WorkmuxDialog";

export function WorkmuxDialogHost() {
  const [open, setOpen] = useState(false);
  const primaryEnvironmentId = usePrimaryEnvironmentId();

  useEffect(() => {
    return onOpenWorkmuxDialog(() => {
      setOpen(true);
    });
  }, []);

  return <WorkmuxDialog open={open} onOpenChange={setOpen} environmentId={primaryEnvironmentId} />;
}
