"use client";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { Snippet } from "../components/snippet";
import { useViewer } from "../components/viewer";
import { PlusIcon, TrashIcon } from "../icons";
import { callApi, errorMessage, formatDate } from "../posts";
import { sessionToken } from "../session";

type Role = "editor" | "reviewer";
type Member = { id: string; name: string; role: Role; createdAt: string };

const roles: { id: Role; label: string; description: string }[] = [
  { id: "editor", label: "Editor", description: "Writes posts, submits them, and schedules or publishes approved ones." },
  { id: "reviewer", label: "Reviewer", description: "Approves posts or asks for changes. Can't write or publish." },
];

export default function TeamPage() {
  const { viewer } = useViewer();
  if (!viewer.resolved || viewer.role !== "admin") return <main className="card text-sm">Only the admin can manage the team.</main>;
  return <TeamAdmin key={sessionToken()} />;
}

function TeamAdmin() {
  const { viewer, refresh: refreshViewer } = useViewer();
  const [members, setMembers] = useState<Member[] | undefined>(undefined);
  const [name, setName] = useState("");
  const [role, setRole] = useState<Role>("editor");
  /** The new member's access token, which the API shows only once. */
  const [added, setAdded] = useState<{ id: string; name: string; token: string } | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setMembers(await callApi<Member[]>("/members"));
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    try {
      await action();
      await Promise.all([load(), refreshViewer()]);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const add = (event: FormEvent) => {
    event.preventDefault();
    const session = sessionToken();
    void run(async () => {
      const { member, token } = await callApi<{ member: Member; token: string }>("/members", { body: { name: name.trim(), role } });
      if (sessionToken() !== session) return;
      setAdded({ id: member.id, name: member.name, token });
      setName("");
    });
  };

  const remove = (member: Member) => {
    if (!window.confirm(`Remove ${member.name}? They are signed out at once.`)) return;
    void run(async () => {
      await callApi(`/members/${encodeURIComponent(member.id)}/remove`, { method: "POST" });
      if (added?.id === member.id) setAdded(undefined);
    });
  };

  return (
    <main className="space-y-6">
      <section className="card bg-gradient-to-br from-brand/10 to-transparent">
        <h1 className="text-2xl font-bold tracking-tight">Team</h1>
        <p className="mt-1 text-sm text-ink-muted">
          {viewer.approvalRequired
            ? "Approvals are on: every post, yours included, must be approved before it can be scheduled or published."
            : "Adding someone turns approvals on: every post, yours included, must then be approved before it can be scheduled or published."}
        </p>
      </section>

      <form onSubmit={add} className="card space-y-4">
        <h2 className="text-lg font-semibold">Add a member</h2>
        <label className="block text-sm font-medium sm:max-w-sm">
          Name
          <input type="text" required maxLength={80} value={name} onChange={(event) => setName(event.target.value)} className="field mt-1 font-normal" autoComplete="off" />
        </label>
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">Role</legend>
          {roles.map(({ id, label, description }) => (
            <label key={id} className="flex items-start gap-2 text-sm">
              <input type="radio" name="role" checked={role === id} onChange={() => setRole(id)} className="mt-1 accent-brand" />
              <span>
                <span className="font-medium">{label}</span> <span className="text-ink-muted">— {description}</span>
              </span>
            </label>
          ))}
        </fieldset>
        <button type="submit" className="btn-primary" disabled={busy || !name.trim()}>
          <PlusIcon width={16} height={16} /> Add member
        </button>
      </form>

      <div role="status" aria-live="polite" className="space-y-3">
        {error ? <p className="card border-rose-500/40 py-3 text-sm text-rose-500">{error}</p> : null}
        {added ? (
          <section className="card space-y-3 border-emerald-500/40" aria-label="New access token">
            <p className="text-sm">
              <strong className="font-semibold">{added.name}&apos;s access token.</strong> Send it to them privately; they sign in with it. It is not shown again.
            </p>
            <Snippet>{added.token}</Snippet>
          </section>
        ) : null}
      </div>

      <section className="card space-y-3">
        <h2 className="text-lg font-semibold">Members</h2>
        {members === undefined ? (
          error ? null : <p className="text-sm text-ink-muted">Loading…</p>
        ) : members.length === 0 ? (
          <p className="text-sm text-ink-muted">Nobody yet. You are the only one with access.</p>
        ) : (
          <ul className="divide-y divide-edge" aria-label="Members">
            {members.map((member) => (
              <li key={member.id} className="flex flex-wrap items-center gap-3 py-3 text-sm">
                <span className="font-medium">{member.name}</span>
                <span className="badge capitalize">{member.role}</span>
                <span className="text-xs text-ink-muted">Added {formatDate(member.createdAt)}</span>
                <button type="button" className="btn-ghost ml-auto px-3 py-1.5 text-xs" disabled={busy} onClick={() => remove(member)}>
                  <TrashIcon width={14} height={14} /> Remove<span className="sr-only"> {member.name}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
