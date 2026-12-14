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
  type RegisterRequest,
} from "./auth";

export interface AuthContextValue {
  user: AuthUser | null;
  isLoading: boolean;
  isAuthenticated: boolean;
  isOffline: boolean;
  login: (username: string, password: string, keepSignedIn?: boolean) => Promise<AuthUser>;
  register: (input: RegisterRequest) => Promise<AuthUser>;
  logout: () => Promise<void>;
  retryConnection: () => Promise<void>;
}

interface RestoreResult {
  user: AuthUser | null;
  offline: boolean;
}

const AuthContext = createContext<AuthContextValue | null>(null);

async function attemptSessionRestore(): Promise<RestoreResult> {
  const refreshToken = getRefreshToken();
  if (!refreshToken) {
    return { user: null, offline: false };
  }
  try {
    const accessToken = await refreshAccessToken();
    const restored = await fetchCurrentUserDirect(accessToken);
    return { user: restored, offline: false };
  } catch (err) {
    if (err instanceof AuthError && isTerminalAuthError(err.status, err.detail)) {
      clearTokens();
      return { user: null, offline: false };
    }
    const stillHasRefreshToken = Boolean(getRefreshToken());
    const isOfflineError =
      stillHasRefreshToken &&
      (!(err instanceof AuthError) || err.status === 0 || err.status === 429 || err.status >= 500);
    return { user: null, offline: isOfflineError };
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isOffline, setIsOffline] = useState<boolean>(false);
  // Preserved across React 18 StrictMode double-mount so single-use refresh runs only once.
  const restorePromiseRef = useRef<Promise<RestoreResult> | null>(null);
  const sessionEpochRef = useRef(0);

  const persistUserId = useCallback((userId: string | null) => {
    try {
      if (userId) window.localStorage.setItem(USER_ID_STORAGE_KEY, userId);
      else window.localStorage.removeItem(USER_ID_STORAGE_KEY);
    } catch {
      // Authentication still works when browser storage is unavailable.
    }
  }, []);

  useEffect(() => {
    const unsubscribeFailure = setAuthFailureListener(() => {
      sessionEpochRef.current += 1;
      persistUserId(null);
      setUser(null);
      setIsOffline(false);
    });
    const unsubscribeOffline = setOfflineStateListener((offline) => {
      setIsOffline(offline);
    });
    return () => {
      unsubscribeFailure();
      unsubscribeOffline();
    };
  }, [persistUserId]);

  useEffect(() => {
    const handleStorage = (event: StorageEvent) => {
      if (event.storageArea !== window.localStorage || event.key !== USER_ID_STORAGE_KEY) return;
      if (event.newValue === null) {
        sessionEpochRef.current += 1;
        clearTokens();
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
  }, [user]);

  useEffect(() => {
    let active = true;
    const startEpoch = sessionEpochRef.current;

    if (!restorePromiseRef.current) {
      restorePromiseRef.current = attemptSessionRestore();
    }

    void restorePromiseRef.current.then((result) => {
      if (!active || sessionEpochRef.current !== startEpoch) return;
      setUser(result.user);
      if (result.user) persistUserId(result.user.user_id);
      setIsOffline(result.offline);
      setIsLoading(false);
    });

    return () => {
      active = false;
    };
  }, [persistUserId]);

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
      setIsOffline(false);
      setIsLoading(false);
      return;
    }

    setIsLoading(true);
    const result = await attemptSessionRestore();
    if (sessionEpochRef.current !== startEpoch) return;
    setUser(result.user);
    if (result.user) persistUserId(result.user.user_id);
    setIsOffline(result.offline);
    setIsLoading(false);
  }, [user, persistUserId]);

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
      try {
        const currentUser = await fetchCurrentUserDirect(tokens.access_token);
        if (sessionEpochRef.current !== startEpoch) {
          throw new AuthError("Session cleared during login", 401, "not_authenticated");
        }
        setUser(currentUser);
        persistUserId(currentUser.user_id);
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
        }
        if (sessionEpochRef.current === startEpoch) {
          setUser(null);
        }
        throw err;
      }
    },
    [persistUserId],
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
    persistUserId(null);
    setUser(null);
    setIsOffline(false);
    setIsLoading(false);
    await logoutUser();
  }, [persistUserId]);

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      isLoading,
      isAuthenticated: user !== null,
      isOffline,
      login,
      register,
      logout,
      retryConnection,
    }),
    [user, isLoading, isOffline, login, register, logout, retryConnection],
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
