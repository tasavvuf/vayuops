"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { useRouter } from "next/navigation";
import { ApiError, UNAUTHORIZED_EVENT, errorMessage, getToken, setToken } from "@/lib/api";
import { gateway } from "@/lib/gateway";
import type { AuthUser, UserRole } from "@/lib/types";

export type AuthStatus = "loading" | "authenticated" | "anonymous";

interface AuthContextValue {
  user: AuthUser | null;
  status: AuthStatus;
  bootstrapError: string | null;
  login: (email: string, password: string) => Promise<AuthUser>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export const ROLE_RANK: Record<UserRole, number> = { viewer: 1, operator: 2, admin: 3 };

export const ROLE_LABELS: Record<UserRole, string> = {
  viewer: "Viewer",
  operator: "Operator",
  admin: "Admin",
};

export function roleAtLeast(
  user: Pick<AuthUser, "role"> | null | undefined,
  role: UserRole,
): boolean {
  if (!user) return false;
  return ROLE_RANK[user.role] >= ROLE_RANK[role];
}

/** With a stored token the session is verified before it is trusted. */
function initialStatus(): AuthStatus {
  if (typeof window === "undefined") return "loading";
  return getToken() ? "loading" : "anonymous";
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const [user, setUser] = useState<AuthUser | null>(null);
  const [status, setStatus] = useState<AuthStatus>(initialStatus);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);

  useEffect(() => {
    if (status !== "loading") return;
    let cancelled = false;
    gateway
      .me()
      .then((response) => {
        if (cancelled) return;
        setUser(response.user);
        setStatus("authenticated");
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        if (error instanceof ApiError && error.isUnauthorized) {
          setToken(null);
        } else {
          setBootstrapError(errorMessage(error));
        }
        setUser(null);
        setStatus("anonymous");
      });
    return () => {
      cancelled = true;
    };
  }, [status]);

  useEffect(() => {
    const onUnauthorized = () => {
      setToken(null);
      setUser(null);
      setStatus("anonymous");
    };
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, []);

  const login = useCallback(async (email: string, password: string) => {
    const response = await gateway.login({ email, password });
    setToken(response.token);
    setUser(response.user);
    setBootstrapError(null);
    setStatus("authenticated");
    return response.user;
  }, []);

  const logout = useCallback(() => {
    setToken(null);
    setUser(null);
    setStatus("anonymous");
    router.replace("/login");
  }, [router]);

  const value = useMemo<AuthContextValue>(
    () => ({ user, status, bootstrapError, login, logout }),
    [user, status, bootstrapError, login, logout],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error("useAuth must be used inside AuthProvider");
  return value;
}

/** Current user once authenticated; throws in components that require a session. */
export function useReadyUser(): AuthUser {
  const { user, status } = useAuth();
  if (status !== "authenticated" || !user) {
    throw new Error("useReadyUser called before authentication finished");
  }
  return user;
}
