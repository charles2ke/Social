"use client";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { callApi } from "../posts";
import type { SessionState } from "./session-gate";

/** Who is signed in, and whether posts need approval before they can be scheduled or published. */
export type Viewer = { name: string; role: "admin" | "editor" | "reviewer"; approvalRequired: boolean };
export type ViewerSource = { viewer: Viewer; refresh: () => Promise<void> };

/** Assumed until the API answers. It only decides what is shown; the API enforces roles and approvals. */
const unknownViewer: Viewer = { name: "Admin", role: "admin", approvalRequired: false };

export const ViewerContext = createContext<ViewerSource>({ viewer: unknownViewer, refresh: async () => undefined });
export const useViewer = () => useContext(ViewerContext);

const refreshMs = 30_000;

/** Asks the API again whenever someone signs in. */
export function useViewerSource(state: SessionState["kind"]): ViewerSource {
  const [viewer, setViewer] = useState(unknownViewer);
  const latest = useRef(0);

  const refresh = useCallback(async () => {
    const request = ++latest.current;
    const answer = await callApi<Viewer>("/me").catch(() => undefined);
    if (request === latest.current && answer?.role) setViewer(answer);
  }, []);

  useEffect(() => {
    if (state === "signed-out") {
      latest.current += 1;
      setViewer(unknownViewer);
      return;
    }

    if (state !== "signed-in" && state !== "open") return;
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
  }, [state, refresh]);

  return { viewer, refresh };
}
