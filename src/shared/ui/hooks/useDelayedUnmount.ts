import { useEffect, useState } from "react";

/** Keep closing DialogFrame portals mounted long enough for their exit animation to finish. */
export function useDelayedUnmount(open: boolean, delayMs = 220): boolean {
  const [rendered, setRendered] = useState(open);
  useEffect(() => {
    if (open) {
      setRendered(true);
      return;
    }
    if (!rendered) return;
    const reduced = typeof window !== "undefined"
      && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const timer = window.setTimeout(() => setRendered(false), reduced ? 0 : delayMs);
    return () => window.clearTimeout(timer);
  }, [open, rendered, delayMs]);
  return open || rendered;
}
