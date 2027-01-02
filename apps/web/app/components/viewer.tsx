"use client";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { callApi } from "../posts";
import { sessionToken } from "../session";
import type { SessionState } from "./session-gate";

/** Who is signed in, and whether posts need approval before they can be scheduled or published. */
export type Viewer = { name: string; role: "admin" | "editor" | "reviewer"; approvalRequired: boolean; resolved: boolean };
export type ViewerSource = { viewer: Viewer; refresh: () => Promise<void> };

/** No privileges or assumed identity until /me answers. The API still enforces every role and approval. */
const unknownViewer: Viewer = { name: "", role: "reviewer", approvalRequired: false, resolved: false };

export const ViewerContext = createContext<ViewerSource>({ viewer: unknownViewer, refresh: async () => undefined });
export const useViewer = () => useContext(ViewerContext);

const refreshMs = 30_000;

/** Asks the API again whenever someone signs in. */
export function useViewerSource(state: SessionState["kind"]): ViewerSource {
  const [identity, setIdentity] = useState<{ viewer: Viewer; token: string | undefined }>();
  const latest = useRef(0);
  const token = sessionToken();
  const authenticated = state === "signed-in" || state === "open";
  const viewer = authenticated && identity && identity.token === token ? identity.viewer : unknownViewer;

  const refresh = useCallback(async () => {
    const request = ++latest.current;
    const asked = sessionToken();
    const answer = await callApi<Omit<Viewer, "resolved">>("/me").catch(() => undefined);
    if (request === latest.current && asked === sessionToken() && answer?.role) setIdentity({ viewer: { ...answer, resolved: true }, token: asked });
  }, []);

  useEffect(() => {
    latest.current += 1;
    setIdentity(undefined);
    if (!authenticated) return;
    void refresh();
    const refreshIfVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    const timer = window.setInterval(refreshIfVisible, refreshMs);
    window.addEventListener("focus", refreshIfVisible);
    document.addEventListener("visibilitychange", refreshIfVisible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refreshIfVisible);
      document.removeEventListener("visibilitychange", refreshIfVisible);
    };
  }, [authenticated, token, refresh]);

  return { viewer, refresh };
}
