"use client";
import Link from "next/link";
import { useSelectedLayoutSegments } from "next/navigation";
import { useState } from "react";
import { CalendarIcon, ChartIcon, HomeIcon, ListIcon, MenuIcon, SetupIcon, UsersIcon } from "../icons";
import { SessionGate, useSession } from "./session-gate";
import { ThemeToggle } from "./theme";
import { ConnectionWarning } from "./connection-warning";
import { useViewerSource, ViewerContext } from "./viewer";

const links = [
  { href: "/", segment: null, label: "Composer", description: "Write and publish", Icon: HomeIcon },
  { href: "/posts", segment: "posts", label: "Posts", description: "Drafts, queue & history", Icon: ListIcon },
  { href: "/calendar", segment: "calendar", label: "Calendar", description: "Plan and reschedule", Icon: CalendarIcon },
  { href: "/analytics", segment: "analytics", label: "Analytics", description: "Trends and export", Icon: ChartIcon },
  { href: "/team", segment: "team", label: "Team", description: "Roles and approvals", Icon: UsersIcon, adminOnly: true },
  { href: "/setup", segment: "setup", label: "Setup", description: "Connect platforms", Icon: SetupIcon },
];

/** Sticky top bar plus a sidebar that collapses into a disclosure on small screens; pages render behind the sign-in gate. */
export function AppShell({ children }: Readonly<{ children: React.ReactNode }>) {
  const segments = useSelectedLayoutSegments();
  const [open, setOpen] = useState(false);
  const current = segments[0] ?? null;
  const session = useSession();
  const { state } = session;
  const viewerSource = useViewerSource(state.kind);
  const { viewer } = viewerSource;

  const nav = (
    <nav className="flex flex-col gap-1" aria-label="Primary">
      {links.filter((link) => !link.adminOnly || (viewer.resolved && viewer.role === "admin")).map(({ href, segment, label, description, Icon }) => {
        const active = current === segment;
        return (
          <Link
            key={href}
            href={href}
            onClick={() => setOpen(false)}
            aria-current={active ? "page" : undefined}
            className={`flex items-start gap-3 rounded-xl px-3 py-2.5 transition-colors ${
              active ? "bg-brand/10 text-ink ring-1 ring-brand/40" : "text-ink-muted hover:bg-surface-muted hover:text-ink"
            }`}
          >
            <Icon width={18} height={18} className="mt-0.5 shrink-0" />
            <span>
              <span className="block text-sm font-semibold">{label}</span>
              <span className="block text-xs text-ink-muted">{description}</span>
            </span>
          </Link>
        );
      })}
    </nav>
  );

  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-20 border-b border-edge bg-surface/85 backdrop-blur">
        <div className="mx-auto flex max-w-6xl items-center gap-3 px-4 py-3">
          <button
            type="button"
            className="btn-ghost px-2 py-2 md:hidden"
            aria-expanded={open}
            aria-controls="primary-nav"
            onClick={() => setOpen((value) => !value)}
          >
            <MenuIcon width={18} height={18} />
            <span className="sr-only">Toggle navigation</span>
          </button>
          <Link href="/" className="flex items-center gap-2">
            <span className="grid h-8 w-8 place-items-center rounded-xl bg-brand text-sm font-black text-brand-ink">S</span>
            <span className="text-base font-semibold tracking-tight">Social</span>
          </Link>
          <span className="badge hidden sm:inline-flex">Self-hosted</span>
          <div className="ml-auto flex items-center gap-2">
            {state.kind === "signed-in" && viewer.resolved && viewer.role !== "admin" ? (
              <span className="badge">
                {viewer.name} · {viewer.role}
              </span>
            ) : null}
            {state.kind === "signed-in" ? (
              <button
                type="button"
                className="btn-ghost px-3 py-1.5 text-xs"
                title={state.expiresAt ? `Your session ends ${new Date(state.expiresAt).toLocaleString()}` : undefined}
                onClick={() => void session.signOut()}
              >
                Sign out
              </button>
            ) : null}
            <ThemeToggle />
          </div>
        </div>
      </header>

      <div className="mx-auto flex max-w-6xl gap-8 px-4 py-8">
        <aside className="hidden w-60 shrink-0 md:block">
          <div className="sticky top-24">{nav}</div>
        </aside>
        <div className="min-w-0 flex-1">
          <div id="primary-nav" className={`mb-6 card p-3 md:hidden ${open ? "" : "hidden"}`}>
            {nav}
          </div>
          <ViewerContext.Provider value={viewerSource}>
            <SessionGate session={session}>
              <ConnectionWarning refreshKey={current ?? "/"} enabled={state.kind === "signed-in" || state.kind === "open"} />
              {children}
            </SessionGate>
          </ViewerContext.Provider>
        </div>
      </div>
    </div>
  );
}
