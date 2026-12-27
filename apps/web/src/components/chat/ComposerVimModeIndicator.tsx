import type { ComposerVimStatus } from "@t3tools/client-runtime/composer-editor/vim-extension";
import type { VimMode } from "@t3tools/client-runtime/composer-editor/vim";
import { useGT } from "gt-react";

import { cn } from "~/lib/utils";

// Vim's own names for its modes, which vim shows in English in every language.
const MODE_LABELS: Record<VimMode, string> = {
  insert: "INSERT",
  normal: "NORMAL",
  visual: "VISUAL",
  "visual-line": "V-LINE",
  "visual-block": "V-BLOCK",
};

const MODE_CLASS_NAMES: Record<VimMode, string> = {
  insert: "bg-muted-foreground/10 text-muted-foreground",
  normal: "bg-primary/15 text-primary",
  visual: "bg-warning/15 text-warning",
  "visual-line": "bg-warning/15 text-warning",
  "visual-block": "bg-warning/15 text-warning",
};

/** The composer's vim mode and half-typed command, so waiting for a motion never looks like ignored keys. */
export function ComposerVimModeIndicator({ status }: { status: ComposerVimStatus }) {
  const gt = useGT();
  const mode = MODE_LABELS[status.mode];
  return (
    <div
      dir="ltr"
      data-composer-vim-mode={status.mode}
      className={cn(
        "me-2 flex h-6 shrink-0 items-center gap-1 rounded-(--control-radius) px-1.5 font-mono text-2xs font-medium",
        MODE_CLASS_NAMES[status.mode],
      )}
    >
      <span role="status" aria-label={gt`Vim mode: ${{ mode }}`}>
        {mode}
      </span>
      {status.pending ? <span className="opacity-70">{status.pending}</span> : null}
    </div>
  );
}
