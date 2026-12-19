import { useEffect, useState } from "react";

export const SLOW_LOADING_HINT_MS = 4000;
export const VERY_SLOW_LOADING_HINT_MS = 15000;
export const SLOW_LOADING_MESSAGE = "Getting things ready\u2026";
export const VERY_SLOW_LOADING_MESSAGE = "Still working. The first visit can take a minute.";

export function useSlowLoadingMessage(active: boolean): string | null {
  const [stage, setStage] = useState<0 | 1 | 2>(0);

  useEffect(() => {
    if (!active) {
      setStage(0);
      return;
    }

    const slowTimer = window.setTimeout(() => {
      setStage((prev) => (prev < 1 ? 1 : prev));
    }, SLOW_LOADING_HINT_MS);

    const verySlowTimer = window.setTimeout(() => {
      setStage(2);
    }, VERY_SLOW_LOADING_HINT_MS);

    return () => {
      window.clearTimeout(slowTimer);
      window.clearTimeout(verySlowTimer);
    };
  }, [active]);

  if (!active || stage === 0) return null;
  return stage === 1 ? SLOW_LOADING_MESSAGE : VERY_SLOW_LOADING_MESSAGE;
}
