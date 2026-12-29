import { useGT } from "gt-react";
import { memo } from "react";

import { vimModeLabel, vimPendingLabel, type VimMode, type VimState } from "~/composerVim";
import { cn } from "~/lib/utils";

/**
 * Insert is deliberately the quiet one: it is where the composer normally
 * lives, so it should not compete with the prompt. Normal takes the accent,
 * and every visual mode shares one colour because they differ only in what
 * they select.
 */
const MODE_CLASS_NAMES: Record<VimMode, string> = {
  insert: "bg-muted-foreground/10 text-muted-foreground",
  normal: "bg-primary/15 text-primary",
  visual: "bg-warning/15 text-warning",
  "visual-line": "bg-warning/15 text-warning",
  "visual-block": "bg-warning/15 text-warning",
};

/**
 * Which vim mode the composer is in, and the half-typed command if there is
 * one. Without it nothing on screen distinguishes "waiting for a motion"
 * from "ignoring your keys".
 */
export const ComposerVimModeIndicator = memo(function ComposerVimModeIndicator(props: {
  state: VimState;
  size?: "sm" | "xs";
}) {
  const gt = useGT();
  const label = vimModeLabel(props.state.mode);
  const pending = vimPendingLabel(props.state);
  return (
    <div
      data-composer-vim-mode={props.state.mode}
      role="status"
      aria-live="polite"
      aria-label={gt`Vim ${{ label }} mode`}
      className={cn(
        "flex shrink-0 items-center gap-1 me-2 rounded-md px-2 font-medium tracking-wide tabular-nums font-mono",
        props.size === "xs" ? "h-5.5 text-3xs" : "h-7 text-2xs",
        MODE_CLASS_NAMES[props.state.mode],
      )}
    >
      <span>{label}</span>
      {pending ? <span className="opacity-70">{pending}</span> : null}
    </div>
  );
});
