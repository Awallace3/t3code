const WORKMUX_DIALOG_OPEN_EVENT = "t3code:open-workmux-dialog";

export function openWorkmuxDialog(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(WORKMUX_DIALOG_OPEN_EVENT));
  }
}

export function onOpenWorkmuxDialog(listener: () => void): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }
  const handler = () => {
    listener();
  };
  window.addEventListener(WORKMUX_DIALOG_OPEN_EVENT, handler);
  return () => window.removeEventListener(WORKMUX_DIALOG_OPEN_EVENT, handler);
}
