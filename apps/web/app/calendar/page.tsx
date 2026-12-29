"use client";
import Link from "next/link";
import { type DragEvent, type FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { ApprovalBadge } from "../components/approval";
import { CsvImport } from "../components/csv-import";
import { StatusBadge } from "../components/post-status";
import { StorageNotice, useStorageMode } from "../components/storage-notice";
import { useViewer } from "../components/viewer";
import { PencilIcon, PlatformIcon, XIcon } from "../icons";
import { platformMeta } from "../platforms";
import { ApiError, callApi, errorMessage, formatDate, statusMeta, toLocalInputValue, type StoredPost } from "../posts";

type View = "week" | "month";
type Notice = { message: string; tone: "success" | "error" };

const refreshMs = 10_000;
/** Where a draft without a planned time lands when it is dropped on a day. */
const defaultHour = 9;

const dayKey = (date: Date) => `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
/** Calendar arithmetic, not 24-hour steps, so days stay aligned across daylight saving changes. */
const addDays = (date: Date, days: number) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
const startOfWeek = (date: Date) => addDays(date, -((date.getDay() + 6) % 7));

function visibleDays(view: View, anchor: Date): Date[] {
  const first = startOfWeek(view === "week" ? anchor : new Date(anchor.getFullYear(), anchor.getMonth(), 1));
  const lastOfMonth = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 0);
  const count = view === "week" ? 7 : Math.ceil((Math.round((lastOfMonth.getTime() - first.getTime()) / 86_400_000) + 1) / 7) * 7;
  return Array.from({ length: count }, (_, index) => addDays(first, index));
}

/** When the post goes, or went, out; undefined for a draft without a planned time. */
function timeOf(post: StoredPost): Date | undefined {
  if (post.status === "scheduled") {
    const times = [post.scheduledFor, post.nextAttemptAt].flatMap((value) => {
      const time = value ? Date.parse(value) : Number.NaN;
      return Number.isNaN(time) ? [] : [time];
    });
    if (times.length) return new Date(Math.max(...times));
  }
  if (post.status === "published") {
    const completed = (post.attempts ?? [])
      .filter((attempt) => attempt.status === "success" && attempt.completedAt)
      .flatMap((attempt) => {
        const time = Date.parse(attempt.completedAt!);
        return Number.isNaN(time) ? [] : [time];
      });
    if (completed.length) return new Date(Math.max(...completed));
  }
  if (post.scheduledFor) return new Date(post.scheduledFor);
  return post.status === "draft" ? undefined : new Date(post.createdAt);
}

const isMovable = (post: StoredPost) => post.status === "draft" || post.status === "scheduled";

/** The same local time on another day. */
function onDay(post: StoredPost, day: Date): Date {
  const at = (hours: number, minutes = 0) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), hours, minutes);
  const time = timeOf(post);
  if (time) return at(time.getHours(), time.getMinutes());
  const now = new Date();
  if (dayKey(day) !== dayKey(now) || at(defaultHour) > now) return at(defaultHour);
  // The next full hour, but never past the day it was dropped on.
  return now.getHours() < 23 ? at(now.getHours() + 1) : at(23, 59);
}

function PostChip({ post, selected, movable, onSelect }: { post: StoredPost; selected: boolean; movable: boolean; onSelect: () => void }) {
  const time = timeOf(post);
  return (
    <button
      type="button"
      draggable={movable}
      onDragStart={(event) => {
        event.dataTransfer.setData("text/plain", post.id);
        event.dataTransfer.effectAllowed = "move";
      }}
      onClick={onSelect}
      aria-pressed={selected}
      className={`w-full rounded-lg border p-1.5 text-left text-xs ${statusMeta[post.status].className || "border-dashed border-edge bg-surface-muted"} ${
        movable ? "cursor-grab active:cursor-grabbing" : ""
      } ${selected ? "ring-2 ring-brand" : ""}`}
    >
      <span className="flex flex-wrap items-center gap-1">
        {time ? <span className="font-semibold tabular-nums">{time.toLocaleTimeString(undefined, { timeStyle: "short" })}</span> : null}
        {post.platforms.map((platform) => (
          <PlatformIcon key={platform} platform={platform} width={12} height={12} />
        ))}
      </span>
      <span className="line-clamp-2 break-words text-ink">{post.text || "No text"}</span>
      <span className="sr-only">
        {statusMeta[post.status].label}, {post.platforms.map((platform) => platformMeta(platform).label).join(", ") || "no platforms"}
      </span>
    </button>
  );
}

/** Details of the picked post, and a way to move it without dragging. */
function SelectedPost({ post, canWrite, busy, onMove, onClose }: {
  post: StoredPost;
  canWrite: boolean;
  busy: boolean;
  onMove: (when: Date) => void;
  onClose: () => void;
}) {
  const time = timeOf(post);
  const [value, setValue] = useState(time ? toLocalInputValue(time) : "");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const when = new Date(value);
    if (!Number.isNaN(when.getTime())) onMove(when);
  };
  return (
    <section className="card space-y-3 p-4" aria-label="Selected post">
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge status={post.status} />
        <ApprovalBadge approval={post.approval} />
        <span className="text-xs text-ink-muted">{time ? formatDate(time.toISOString()) : "No planned time"}</span>
        <button type="button" className="btn-ghost ml-auto px-2 py-1" onClick={onClose}>
          <XIcon width={14} height={14} />
          <span className="sr-only">Close</span>
        </button>
      </div>
      <p className="line-clamp-3 whitespace-pre-wrap break-words text-sm">{post.text || "No text"}</p>
      {canWrite && isMovable(post) ? (
        <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
          <label className="text-sm font-medium">
            Move to
            <input type="datetime-local" required value={value} onChange={(event) => setValue(event.target.value)} className="field mt-1 font-normal" />
          </label>
          <button type="submit" className="btn-primary" disabled={busy}>
            Move
          </button>
          <Link href={`/?post=${encodeURIComponent(post.id)}`} className="btn-ghost">
            <PencilIcon width={16} height={16} /> Edit
          </Link>
        </form>
      ) : null}
    </section>
  );
}

export default function CalendarPage() {
  const storage = useStorageMode();
  const { viewer } = useViewer();
  const canWrite = viewer.role !== "reviewer";
  const [view, setView] = useState<View>("month");
  const [anchor, setAnchor] = useState(() => new Date());
  const [posts, setPosts] = useState<StoredPost[]>([]);
  const [selectedId, setSelectedId] = useState<string | undefined>(undefined);
  const [target, setTarget] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<Notice | undefined>(undefined);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    try {
      setPosts(await callApi<StoredPost[]>("/posts", { signal }));
      setLoadError(undefined);
    } catch (error) {
      if (!signal?.aborted && !(error instanceof ApiError && error.status === 401)) setLoadError(errorMessage(error));
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh(controller.signal);
    }, refreshMs);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [refresh]);

  const { byDay, unplanned } = useMemo(() => {
    const byDay = new Map<string, StoredPost[]>();
    const unplanned: StoredPost[] = [];
    for (const post of posts) {
      if (post.status === "cancelled") continue;
      const time = timeOf(post);
      if (!time) unplanned.push(post);
      else byDay.set(dayKey(time), [...(byDay.get(dayKey(time)) ?? []), post]);
    }
    for (const list of byDay.values()) list.sort((a, b) => Number(timeOf(a)) - Number(timeOf(b)));
    return { byDay, unplanned };
  }, [posts]);

  const days = visibleDays(view, anchor);
  const today = dayKey(new Date());
  const selected = posts.find((post) => post.id === selectedId);
  const title =
    view === "month"
      ? anchor.toLocaleDateString(undefined, { month: "long", year: "numeric" })
      : `${days[0].toLocaleDateString(undefined, { dateStyle: "medium" })} – ${days[6].toLocaleDateString(undefined, { dateStyle: "medium" })}`;
  const step = (direction: 1 | -1) =>
    setAnchor((date) => (view === "week" ? addDays(date, 7 * direction) : new Date(date.getFullYear(), date.getMonth() + direction, 1)));

  /** Moves a queued post in the queue; a draft only gets a planned time, so nothing publishes because it was dragged. */
  const move = async (post: StoredPost, when: Date) => {
    if (when.getTime() === timeOf(post)?.getTime()) return;
    if (when.getTime() <= Date.now()) {
      setNotice({ message: `${formatDate(when.toISOString())} has already passed. Pick a time in the future.`, tone: "error" });
      return;
    }
    const scheduledFor = when.toISOString();
    setBusy(true);
    setNotice(undefined);
    try {
      const moved =
        post.status === "scheduled"
          ? await callApi<StoredPost>("/schedule", { body: { id: post.id, platforms: post.platforms, scheduledFor } })
          : await callApi<StoredPost>(`/drafts/${encodeURIComponent(post.id)}`, { body: { scheduledFor } });
      setPosts((items) => items.map((item) => (item.id === moved.id ? moved : item)));
      setNotice({
        message: moved.status === "scheduled" ? `Rescheduled to ${formatDate(scheduledFor)}.` : `Planned for ${formatDate(scheduledFor)}. It stays a draft until you schedule it.`,
        tone: "success",
      });
    } catch (error) {
      setNotice({ message: errorMessage(error), tone: "error" });
    } finally {
      setBusy(false);
      void refresh();
    }
  };

  const drop = (event: DragEvent, day: Date) => {
    event.preventDefault();
    setTarget(undefined);
    const post = posts.find((item) => item.id === event.dataTransfer.getData("text/plain"));
    if (post && isMovable(post) && canWrite && !busy) void move(post, onDay(post, day));
  };

  const chip = (post: StoredPost) => (
    <li key={post.id}>
      <PostChip
        post={post}
        selected={post.id === selectedId}
        movable={canWrite && isMovable(post)}
        onSelect={() => setSelectedId((current) => (current === post.id ? undefined : post.id))}
      />
    </li>
  );

  return (
    <main className="space-y-6">
      <section className="card bg-gradient-to-br from-brand/10 to-transparent">
        <h1 className="text-2xl font-bold tracking-tight">Calendar</h1>
        <p className="mt-1 text-sm text-ink-muted">
          Everything planned, queued and published. {canWrite ? "Drag a post to another day, or select it to pick an exact time. " : ""}
          Times are in your time zone ({Intl.DateTimeFormat().resolvedOptions().timeZone}).
        </p>
      </section>

      <StorageNotice mode={storage} />

      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="btn-ghost px-3 py-1.5" onClick={() => step(-1)} aria-label={`Previous ${view}`}>
          ‹
        </button>
        <button type="button" className="btn-ghost px-3 py-1.5" onClick={() => setAnchor(new Date())}>
          Today
        </button>
        <button type="button" className="btn-ghost px-3 py-1.5" onClick={() => step(1)} aria-label={`Next ${view}`}>
          ›
        </button>
        <h2 className="text-lg font-semibold" aria-live="polite">
          {title}
        </h2>
        <div role="group" aria-label="Calendar view" className="ml-auto flex gap-2">
          {(["week", "month"] as const).map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={view === option}
              onClick={() => setView(option)}
              className={`btn border px-3 py-1.5 text-xs capitalize ${view === option ? "border-brand bg-brand/10 text-ink" : "border-edge bg-surface text-ink-muted"}`}
            >
              {option}
            </button>
          ))}
        </div>
      </div>

      <div role="status" aria-live="polite">
        {notice ? (
          <p className={`card py-3 text-sm ${notice.tone === "error" ? "border-rose-500/40 text-rose-500" : "border-emerald-500/40 text-emerald-600"}`}>{notice.message}</p>
        ) : null}
      </div>
      {loadError ? <p className="card border-rose-500/40 py-3 text-sm text-rose-500">{loadError}</p> : null}

      {selected ? (
        <SelectedPost
          key={`${selected.id} ${selected.scheduledFor ?? ""}`}
          post={selected}
          canWrite={canWrite}
          busy={busy}
          onMove={(when) => void move(selected, when)}
          onClose={() => setSelectedId(undefined)}
        />
      ) : null}

      <div className="overflow-x-auto">
        <div className="grid min-w-[44rem] grid-cols-7 gap-px overflow-hidden rounded-2xl border border-edge bg-edge">
          {days.slice(0, 7).map((day) => (
            <div key={day.getDay()} className="bg-surface p-2 text-center text-xs font-semibold text-ink-muted" aria-hidden="true">
              {day.toLocaleDateString(undefined, { weekday: "short" })}
            </div>
          ))}
          {days.map((day) => {
            const key = dayKey(day);
            const outside = view === "month" && day.getMonth() !== anchor.getMonth();
            return (
              <section
                key={key}
                aria-label={day.toLocaleDateString(undefined, { dateStyle: "full" })}
                onDragOver={(event) => {
                  if (!canWrite) return;
                  event.preventDefault();
                  setTarget(key);
                }}
                onDragLeave={() => setTarget((current) => (current === key ? undefined : current))}
                onDrop={(event) => drop(event, day)}
                className={`min-w-0 space-y-1 p-1.5 ${view === "week" ? "min-h-80" : "min-h-28"} ${target === key ? "bg-brand/20" : outside ? "bg-surface-muted" : "bg-surface"}`}
              >
                <p className={`text-xs tabular-nums ${key === today ? "font-bold text-brand" : outside ? "text-ink-muted opacity-60" : "text-ink-muted"}`} aria-current={key === today ? "date" : undefined}>
                  {day.getDate()}
                </p>
                <ul className="space-y-1">{(byDay.get(key) ?? []).map(chip)}</ul>
              </section>
            );
          })}
        </div>
      </div>

      {unplanned.length > 0 ? (
        <section className="card space-y-3 p-4" aria-label="Drafts without a planned time">
          <h2 className="font-semibold">Drafts without a planned time</h2>
          <ul className="grid gap-2 sm:grid-cols-3">{unplanned.map(chip)}</ul>
        </section>
      ) : null}

      {canWrite ? <CsvImport onImported={() => void refresh()} /> : null}
    </main>
  );
}
