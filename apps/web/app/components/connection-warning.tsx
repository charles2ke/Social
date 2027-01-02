"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { callApi } from "../posts";

type Account = { platform: string; requiresReconnect?: boolean };

export function ConnectionWarning({ refreshKey, enabled }: { refreshKey: string; enabled: boolean }) {
  const [reconnect, setReconnect] = useState(false);

  useEffect(() => {
    if (!enabled) return;
    let controller: AbortController | undefined;
    const refresh = () => {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      void callApi<Account[]>("/accounts", { signal })
        .then((accounts) => {
          if (signal.aborted) return;
          const facebook = accounts.filter((account) => account.platform === "facebook");
          setReconnect(facebook.length > 0 && facebook.every((account) => account.requiresReconnect));
        })
        .catch(() => {
          // Connection status is advisory here; the publisher still enforces it.
        });
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      controller?.abort();
      window.removeEventListener("focus", refresh);
    };
  }, [enabled, refreshKey]);

  if (!enabled || !reconnect) return null;
  return (
    <aside role="status" aria-label="Facebook connection warning" className="card mb-6 border-amber-500/40 text-sm">
      Facebook needs reconnection before publishing, including photos and videos. Older connections may use a personal user token instead of a Page access token.{" "}
      <Link href="/setup" className="font-semibold underline">Reconnect Facebook in Setup</Link>
      {" "}If you are not an admin, ask your admin to reconnect.
    </aside>
  );
}
