import "./lib/immediateShim";
import React from "react";
import ReactDOM from "react-dom/client";
import { RouterProvider } from "react-router-dom";
import { AuthProvider } from "./lib/AuthContext";
import { applyTheme, getSavedTheme } from "./lib/theme";
import { ThemeProvider } from "./lib/ThemeContext";
import { MessagingProvider } from "./messaging/MessagingProvider";
import { router } from "./router";
import "./styles.css";

applyTheme(getSavedTheme());

try {
  window.localStorage.removeItem("nullspace.username");
} catch {
  /* ignore */
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ThemeProvider>
      <AuthProvider>
        <MessagingProvider>
          <RouterProvider router={router} />
        </MessagingProvider>
      </AuthProvider>
    </ThemeProvider>
  </React.StrictMode>,
);
