import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  AuthError,
  clearTokens,
  fetchCurrentUser,
  fetchCurrentUserDirect,
  getRefreshStorageKind,
  getRefreshToken,
  isTerminalAuthError,
  loginUser,
  logoutUser,
  refreshAccessToken,
  registerUser,
  setAuthFailureListener,
  setOfflineStateListener,
  USER_ID_STORAGE_KEY,
  type AuthUser,
  type RefreshStorageKind,
  type RegisterRequest,
} from "./auth";

import { clearSessionRedirectState } from "./authRedirect";
import { clearUserSessionStorage } from "./draftStore";
import { markAppVisited } from "./introState";

export type AuthEndReason = "none" | "expired" | "logged_out";

export interface AuthContextValue {
  user: AuthUser | null;
  isLoading: boolean;
  isAuthenticated: boolean;
  isOffline: boolean;
  authEndReason?: AuthEndReason;
  storageKind?: RefreshStorageKind | null;
  login: (username: string, password: string, keepSignedIn?: boolean) => Promise<AuthUser>;
  register: (input: RegisterRequest) => Promise<AuthUser>;
  logout: () => Promise<void>;
  retryConnection: () => Promise<void>;
}

interface RestoreResult {
  user: AuthUser | null;
  offline: boolean;
  storageKind: RefreshStorageKind | null;
  authEndReason: AuthEndReason;
}

const AuthContext = createContext<AuthContextValue | null>(null);

async function attemptSessionRestore(): Promise<RestoreResult> {
  const refreshToken = getRefreshToken();
  if (!refreshToken) {
    return { user: null, offline: false, storageKind: null, authEndReason: "none" };
  }
  try {
    const accessToken = await refreshAccessToken();
    const restored = await fetchCurrentUserDirect(accessToken);
    return {
      user: restored,
      offline: false,
      storageKind: getRefreshStorageKind(),
      authEndReason: "none",
    };
  } catch (err) {
    if (err instanceof AuthError && isTerminalAuthError(err.status, err.detail)) {
      clearTokens();
      return { user: null, offline: false, storageKind: null, authEndReason: "expired" };
    }
    const stillHasRefreshToken = Boolean(getRefreshToken());
    const isOfflineError =
      stillHasRefreshToken &&
      (!(err instanceof AuthError) || err.status === 0 || err.status === 429 || err.status >= 500);
    return {
      user: null,
      offline: isOfflineError,
      storageKind: isOfflineError ? getRefreshStorageKind() : null,
      authEndReason: "none",
    };
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isOffline, setIsOffline] = useState<boolean>(false);
  const [authEndReason, setAuthEndReason] = useState<AuthEndReason>("none");
  const [storageKind, setStorageKind] = useState<RefreshStorageKind | null>(() =>
    getRefreshStorageKind(),
  );
  // Preserved across React 18 StrictMode double-mount so single-use refresh runs only once.
  const restorePromiseRef = useRef<Promise<RestoreResult> | null>(null);
  const sessionEpochRef = useRef(0);
  const userRef = useRef<AuthUser | null>(user);
  userRef.current = user;
  // Tracked in a ref because clearTokens() removes the refresh token before authFailureListener runs.
  const sessionKindRef = useRef<RefreshStorageKind | null>(getRefreshStorageKind());

  const setSessionKind = useCallback((kind: RefreshStorageKind | null) => {
    sessionKindRef.current = kind;
    setStorageKind(kind);
  }, []);

  const persistUserId = useCallback((userId: string | null) => {
    try {
      if (userId) window.localStorage.setItem(USER_ID_STORAGE_KEY, userId);
      else window.localStorage.removeItem(USER_ID_STORAGE_KEY);
    } catch {
      // Authentication still works when browser storage is unavailable.
    }
  }, []);

  const applyRestoreResult = useCallback(
    (result: RestoreResult) => {
      const wasPersistent = sessionKindRef.current === "local";
      setSessionKind(result.storageKind);
      setUser(result.user);
      if (result.user) {
        markAppVisited();
      }
      if (result.user && result.storageKind === "local") {
        persistUserId(result.user.user_id);
      } else if (!result.user && !result.offline && wasPersistent) {
        persistUserId(null);
      }
      setIsOffline(result.offline);
      setAuthEndReason(result.authEndReason);
      setIsLoading(false);
    },
    [persistUserId, setSessionKind],
  );

  useEffect(() => {
    const unsubscribeFailure = setAuthFailureListener(() => {
      sessionEpochRef.current += 1;
      const wasPersistent = sessionKindRef.current === "local";
      setSessionKind(null);
      if (wasPersistent) {
        persistUserId(null);
      }
      setUser(null);
      setIsOffline(false);
      setAuthEndReason("expired");
    });
    const unsubscribeOffline = setOfflineStateListener((offline) => {
      setIsOffline(offline);
    });
    return () => {
      unsubscribeFailure();
      unsubscribeOffline();
    };
  }, [persistUserId, setSessionKind]);

  useEffect(() => {
    const handleStorage = (event: StorageEvent) => {
      if (event.storageArea !== window.localStorage || event.key !== USER_ID_STORAGE_KEY) return;
      if (sessionKindRef.current === "session") return;
      if (event.newValue === null) {
        sessionEpochRef.current += 1;
        setSessionKind(null);
        const logoutUserId = user?.user_id ?? event.oldValue;
        if (logoutUserId) {
          clearUserSessionStorage(logoutUserId);
        }
        clearTokens();
        clearSessionRedirectState();
        setAuthEndReason("logged_out");
        setUser(null);
        setIsOffline(false);
        setIsLoading(false);
        if (globalThis.location.pathname !== "/login") globalThis.location.assign("/login");
      } else {
        if (event.oldValue !== event.newValue && (!user || event.newValue !== user.user_id)) {
          globalThis.location.reload();
        }
      }
    };
    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, [user, setSessionKind]);

  useEffect(() => {
    let active = true;
    const startEpoch = sessionEpochRef.current;

    if (!restorePromiseRef.current) {
      restorePromiseRef.current = attemptSessionRestore();
    }

    void restorePromiseRef.current.then((result) => {
      if (!active || sessionEpochRef.current !== startEpoch) return;
      applyRestoreResult(result);
    });

    return () => {
      active = false;
    };
  }, [applyRestoreResult]);

  const retryConnection = useCallback(async (): Promise<void> => {
    const startEpoch = (sessionEpochRef.current += 1);
    if (user) {
      try {
        const currentUser = await fetchCurrentUser();
        if (sessionEpochRef.current === startEpoch) {
          setUser(currentUser);
          setIsOffline(false);
          setIsLoading(false);
        }
      } catch {
        // Offline/5xx state and token preservation are handled by authFetch.
      }
      return;
    }

    if (!getRefreshToken()) {
      setSessionKind(null);
      setIsOffline(false);
      setIsLoading(false);
      return;
    }

    setIsLoading(true);
    const result = await attemptSessionRestore();
    if (sessionEpochRef.current !== startEpoch) return;
    applyRestoreResult(result);
  }, [user, applyRestoreResult, setSessionKind]);

  useEffect(() => {
    if (!isOffline || typeof window === "undefined") {
      return;
    }
    let active = true;
    let delayMs = 1000;
    let timer: ReturnType<typeof setTimeout>;
    const retry = async () => {
      await retryConnection();
      if (!active) return;
      timer = setTimeout(retry, delayMs);
      delayMs = Math.min(delayMs * 2, 30000);
    };
    const handleOnline = () => { delayMs = 1000; void retryConnection(); };
    timer = setTimeout(retry, delayMs);
    window.addEventListener("online", handleOnline);
    return () => {
      active = false;
      clearTimeout(timer);
      window.removeEventListener("online", handleOnline);
    };
  }, [isOffline, retryConnection]);

  const login = useCallback(
    async (username: string, password: string, keepSignedIn = true): Promise<AuthUser> => {
      const startEpoch = (sessionEpochRef.current += 1);
      const tokens = await loginUser(username, password, keepSignedIn);
      if (sessionEpochRef.current !== startEpoch) {
        throw new AuthError("Session cleared during login", 401, "not_authenticated");
      }
      const nextStorageKind: RefreshStorageKind = keepSignedIn ? "local" : "session";
      setSessionKind(nextStorageKind);
      try {
        const currentUser = await fetchCurrentUserDirect(tokens.access_token);
        if (sessionEpochRef.current !== startEpoch) {
          throw new AuthError("Session cleared during login", 401, "not_authenticated");
        }
        setUser(currentUser);
        markAppVisited();
        if (nextStorageKind === "local") {
          persistUserId(currentUser.user_id);
        }
        clearSessionRedirectState();
        setAuthEndReason("none");
        setIsOffline(false);
        setIsLoading(false);
        return currentUser;
      } catch (err) {
        if (
          sessionEpochRef.current === startEpoch &&
          err instanceof AuthError &&
          isTerminalAuthError(err.status, err.detail)
        ) {
          clearTokens();
          const wasPersistent = sessionKindRef.current === "local";
          setSessionKind(null);
          if (wasPersistent) {
            persistUserId(null);
          }
        }
        if (sessionEpochRef.current === startEpoch) {
          setUser(null);
        }
        throw err;
      }
    },
    [persistUserId, setSessionKind],
  );

  const register = useCallback(
    async (input: RegisterRequest): Promise<AuthUser> => {
      await registerUser(input);
      return await login(input.username, input.password, true);
    },
    [login],
  );

  const logout = useCallback(async (): Promise<void> => {
    sessionEpochRef.current += 1;
    const wasPersistent = sessionKindRef.current === "local";
    let logoutUserId = userRef.current?.user_id ?? null;
    if (!logoutUserId && wasPersistent) {
      try {
        logoutUserId = window.localStorage.getItem(USER_ID_STORAGE_KEY);
      } catch {
        logoutUserId = null;
      }
    }
    setSessionKind(null);
    if (wasPersistent) {
      persistUserId(null);
    }
    if (logoutUserId) {
      clearUserSessionStorage(logoutUserId);
    }
    clearSessionRedirectState();
    setAuthEndReason("logged_out");
    setUser(null);
    setIsOffline(false);
    setIsLoading(false);
    await logoutUser(logoutUserId ?? undefined);
  }, [persistUserId, setSessionKind]);

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      isLoading,
      isAuthenticated: user !== null,
      isOffline,
      authEndReason,
      storageKind,
      login,
      register,
      logout,
      retryConnection,
    }),
    [user, isLoading, isOffline, authEndReason, storageKind, login, register, logout, retryConnection],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return ctx;
}
