import React from "react";
import ReactDOM from "react-dom/client";
import { RouterProvider } from "react-router-dom";
import { AuthProvider } from "./lib/AuthContext";
import { MessagingProvider } from "./messaging/MessagingProvider";
import { router } from "./router";
import "./styles.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <AuthProvider>
      <MessagingProvider>
        <RouterProvider router={router} />
      </MessagingProvider>
    </AuthProvider>
  </React.StrictMode>,
);
