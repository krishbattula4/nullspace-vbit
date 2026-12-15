import { createContext, useContext } from "react";
import type { MessagingSession } from "./session";

export type MessagingStatus = "idle" | "starting" | "ready" | "error";

export type KeysStatus = "idle" | "publishing" | "ok" | "skipped" | "failed";

export interface MessagingContextValue {
  status: MessagingStatus;
  session: MessagingSession | null;
  keysStatus: KeysStatus;
}

export const MessagingContext = createContext<MessagingContextValue | null>(null);

export function useMessaging(): MessagingContextValue {
  const ctx = useContext(MessagingContext);
  if (!ctx) {
    throw new Error("useMessaging must be used within a MessagingProvider");
  }
  return ctx;
}
