import { lazy, Suspense } from "react";
import { createBrowserRouter, type RouteObject } from "react-router-dom";
import { AppShell } from "./AppShell";
import { GuestOnlyRoute } from "./GuestOnlyRoute";
import { ProtectedRoute } from "./ProtectedRoute";
import { IntroPage } from "./pages/IntroPage";
import { LoginPage } from "./pages/LoginPage";
import { RegisterPage } from "./pages/RegisterPage";
import { ChatPage } from "./pages/ChatPage";
import { InvitePage } from "./pages/InvitePage";
import { AuditPage } from "./pages/AuditPage";
import { BackupPage } from "./pages/BackupPage";
import { NotFoundPage } from "./pages/NotFoundPage";
import { RestorePage } from "./pages/RestorePage";
import { RouteErrorPage } from "./pages/RouteErrorPage";
import { VerificationScreen } from "./verify/VerificationScreen";

const LazySpikePage = import.meta.env.DEV
  ? lazy(() => import("./pages/SpikePage").then((m) => ({ default: m.SpikePage })))
  : null;

const LazyVerifyDemoPage = import.meta.env.DEV
  ? lazy(() => import("./verify/VerifyDemoPage").then((m) => ({ default: m.VerifyDemoPage })))
  : null;

const devRoutes: RouteObject[] = import.meta.env.DEV
  ? [
      ...(LazySpikePage
        ? [
            {
              path: "/spike",
              element: (
                <Suspense fallback={<p className="muted">Loading spike...</p>}>
                  <LazySpikePage />
                </Suspense>
              ),
            },
          ]
        : []),
      ...(LazyVerifyDemoPage
        ? [
            {
              path: "/verify-demo",
              element: (
                <Suspense fallback={<p className="muted">Loading verification demo...</p>}>
                  <LazyVerifyDemoPage />
                </Suspense>
              ),
            },
          ]
        : []),
    ]
  : [];

export const routes: RouteObject[] = [
  { path: "/", element: <IntroPage />, errorElement: <RouteErrorPage /> },
  {
    element: <AppShell />,
    errorElement: <RouteErrorPage />,
    children: [
      {
        element: <GuestOnlyRoute />,
        children: [
          { path: "/login", element: <LoginPage /> },
          { path: "/register", element: <RegisterPage /> },
        ],
      },
      {
        element: <ProtectedRoute />,
        children: [
          { path: "/chat", element: <ChatPage /> },
          { path: "/chat/:conversationId", element: <ChatPage /> },
          { path: "/chat/:conversationId/verify", element: <VerificationScreen /> },
          { path: "/invite/:username", element: <InvitePage /> },
          { path: "/backup", element: <BackupPage /> },
          { path: "/restore", element: <RestorePage /> },
          { path: "/audit", element: <AuditPage /> },
        ],
      },
      ...devRoutes,
      { path: "*", element: <NotFoundPage /> },
    ],
  },
];

export const router = createBrowserRouter(routes);
