"use client";

import { useOptimistic, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { setTaskDone, moveTask, type MoveTaskResult } from "@/lib/actions/schedule";
import { addDays } from "@/lib/plan/schema";
import { groupBySubject } from "@/lib/schedule/group";
import { fmtMinutes } from "@/components/ui";

export type TaskItem = {
  id: string;
  kind: "study" | "habit" | "revision" | "break";
  title: string;
  subjectName: string | null;
  minutes: number;
  part: number;
  parts: number;
  status: "pending" | "done" | "skipped";
};

/**
 * showFocusStart: only true for today's own list — past/future days and read-only views don't get it.
 * allowMove: shows a "স্থানান্তর করুন" control on every pending study/revision task. `date`/`today`
 * are then required — every call site already renders one date's tasks at a time, so the date is a
 * list-level prop rather than something added to TaskItem itself.
 */
export function TaskList({
  tasks,
  readOnly = false,
  showFocusStart = false,
  allowMove = false,
  date,
  today,
}: {
  tasks: TaskItem[];
  readOnly?: boolean;
  showFocusStart?: boolean;
  allowMove?: boolean;
  date?: string;
  today?: string;
}) {
  const router = useRouter();
  const [, start] = useTransition();
  const [items, setOptimistic] = useOptimistic(
    tasks,
    (cur, { id, done }: { id: string; done: boolean }) =>
      cur.map((t) =>
        t.id === id
          ? ({ ...t, status: done ? "done" : "pending" } as TaskItem)
          : t,
      ),
  );

  const toggle = (t: TaskItem) => {
    if (readOnly || t.kind === "break") return;
    const done = t.status !== "done";
    start(async () => {
      setOptimistic({ id: t.id, done });
      await setTaskDone(t.id, done);
    });
  };

  const [movingId, setMovingId] = useState<string | null>(null);
  const [customDate, setCustomDate] = useState("");
  const [warning, setWarning] = useState<Record<string, { res: MoveTaskResult; target: string } | null>>({});
  const [busyId, setBusyId] = useState<string | null>(null);

  const openMover = (id: string) => {
    setMovingId(movingId === id ? null : id);
    setCustomDate("");
    setWarning((w) => ({ ...w, [id]: null }));
  };

  const runMove = (id: string, target: string, force = false) => {
    if (!target) return;
    setBusyId(id);
    start(async () => {
      const res = await moveTask(id, target, { force });
      setBusyId(null);
      if (res.ok) {
        setMovingId(null);
        setWarning((w) => ({ ...w, [id]: null }));
        router.refresh();
      } else {
        setWarning((w) => ({ ...w, [id]: { res, target } }));
      }
    });
  };

  // Moving is allowed independent of `readOnly` — a future day's task is still movable even though
  // its checkbox is read-only, since the whole point is pulling a future topic into an earlier day.
  const canMove = (t: TaskItem) => allowMove && (t.kind === "study" || t.kind === "revision") && t.status === "pending";

  const groups = groupBySubject(items);

  return (
    <div className="space-y-4">
      {groups.map((g) => (
        <div key={g.name}>
          <div className="mb-1.5 flex items-center gap-2 text-xs font-semibold text-muted">
            <span className="min-w-0 flex-1 truncate">{g.name}</span>
            {g.minutes > 0 && (
              <span className="shrink-0 font-normal">
                {fmtMinutes(g.minutes)}
              </span>
            )}
          </div>
          <ul className="space-y-2">
            {g.tasks.map((t) => {
              if (t.kind === "break") {
                return (
                  <li
                    key={t.id}
                    className="flex items-center gap-3 rounded-lg border border-dashed border-border bg-transparent p-3 text-sm text-muted"
                  >
                    🌴 {t.title}
                  </li>
                );
              }
              const done = t.status === "done";
              const canFocus =
                showFocusStart &&
                !readOnly &&
                (t.kind === "study" || t.kind === "revision") &&
                !done;
              const movable = canMove(t);
              const isTomorrow = today ? addDays(today, 1) : undefined;
              const w = warning[t.id];
              return (
                <li key={t.id}>
                  <div className="flex items-stretch gap-2">
                    <button
                      type="button"
                      onClick={() => toggle(t)}
                      disabled={readOnly}
                      aria-pressed={done}
                      className={`flex min-w-0 flex-1 items-start gap-3 rounded-lg border p-3 text-left transition ${
                        done
                          ? "border-success/30 bg-success/5"
                          : "border-border bg-surface hover:border-accent"
                      } ${readOnly ? "cursor-default" : ""}`}
                    >
                      <span
                        className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md border text-xs ${
                          done
                            ? "border-success bg-success text-white"
                            : "border-border"
                        }`}
                      >
                        {done && "✓"}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span
                          className={`block break-words text-sm ${done ? "text-muted line-through" : ""}`}
                        >
                          {t.kind === "habit" && "🔁 "}
                          {t.title}
                          {t.parts > 1 && (
                            <span className="text-muted">
                              {" "}
                              (অংশ {t.part}/{t.parts})
                            </span>
                          )}
                        </span>
                      </span>
                      {t.minutes > 0 && (
                        <span className="shrink-0 text-xs text-muted">
                          {fmtMinutes(t.minutes)}
                        </span>
                      )}
                    </button>
                    {canFocus && (
                      <Link
                        href={`/focus/${t.id}`}
                        className="flex shrink-0 items-center rounded-lg bg-accent px-3 text-sm font-medium text-accent-foreground"
                        aria-label="ফোকাস মোডে শুরু করুন"
                      >
                        ▶
                      </Link>
                    )}
                    {movable && (
                      <button
                        type="button"
                        onClick={() => openMover(t.id)}
                        disabled={busyId === t.id}
                        className={`flex shrink-0 items-center rounded-lg border px-2.5 text-sm transition ${
                          movingId === t.id ? "border-accent bg-accent/10 text-accent" : "border-border text-muted hover:border-accent hover:text-accent"
                        }`}
                        aria-label="স্থানান্তর করুন"
                        title="স্থানান্তর করুন"
                      >
                        ↔
                      </button>
                    )}
                  </div>

                  {movable && movingId === t.id && (
                    <div className="mt-2 rounded-lg border border-border bg-background p-3">
                      {!w && (
                        <>
                          <p className="mb-2 text-xs text-muted">কোন তারিখে নিয়ে যাবেন?</p>
                          <div className="flex flex-wrap gap-2">
                            {today && today !== date && (
                              <button
                                type="button"
                                onClick={() => runMove(t.id, today)}
                                disabled={busyId === t.id}
                                className="rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-accent-foreground disabled:opacity-60"
                              >
                                আজকের দিনে নিয়ে আসুন
                              </button>
                            )}
                            {isTomorrow && isTomorrow !== date && (
                              <button
                                type="button"
                                onClick={() => runMove(t.id, isTomorrow)}
                                disabled={busyId === t.id}
                                className="rounded-md border border-border px-3 py-1.5 text-xs font-medium hover:border-accent disabled:opacity-60"
                              >
                                আগামীকাল স্থানান্তর করুন
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => setMovingId(null)}
                              className="rounded-md px-3 py-1.5 text-xs text-muted hover:text-foreground"
                            >
                              বাতিল
                            </button>
                          </div>
                          <div className="mt-2 flex items-center gap-2">
                            <input
                              type="date"
                              value={customDate}
                              min={today}
                              onChange={(e) => setCustomDate(e.target.value)}
                              className="rounded-md border border-border bg-surface px-2 py-1.5 text-xs"
                            />
                            <button
                              type="button"
                              onClick={() => runMove(t.id, customDate)}
                              disabled={!customDate || busyId === t.id}
                              className="rounded-md border border-border px-3 py-1.5 text-xs font-medium hover:border-accent disabled:opacity-40"
                            >
                              অন্য তারিখ নির্বাচন করুন
                            </button>
                          </div>
                        </>
                      )}

                      {w && !w.res.ok && "warning" in w.res && w.res.warning && (() => {
                        const message = w.res.ok || !("message" in w.res) ? "" : w.res.message;
                        const suggestedDate = w.res.ok || !("suggestedDate" in w.res) ? null : w.res.suggestedDate;
                        const target = w.target;
                        return (
                        <div className="space-y-2 text-xs">
                          <p className="text-warning">⚠️ {message}</p>
                          <div className="flex flex-wrap gap-2">
                            <button
                              type="button"
                              onClick={() => runMove(t.id, target, true)}
                              disabled={busyId === t.id}
                              className="rounded-md bg-accent px-3 py-1.5 font-medium text-accent-foreground disabled:opacity-60"
                            >
                              তাও স্থানান্তর করুন
                            </button>
                            {suggestedDate && (
                              <button
                                type="button"
                                onClick={() => runMove(t.id, suggestedDate)}
                                disabled={busyId === t.id}
                                className="rounded-md border border-border px-3 py-1.5 font-medium hover:border-accent disabled:opacity-60"
                              >
                                বিকল্প তারিখে নিন ({suggestedDate})
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => setWarning((prev) => ({ ...prev, [t.id]: null }))}
                              className="rounded-md px-3 py-1.5 text-muted hover:text-foreground"
                            >
                              বাতিল
                            </button>
                          </div>
                        </div>
                        );
                      })()}

                      {w && !w.res.ok && !("warning" in w.res) && (
                        <div className="space-y-2 text-xs">
                          <p className="text-error">{w.res.error}</p>
                          <button
                            type="button"
                            onClick={() => setWarning((prev) => ({ ...prev, [t.id]: null }))}
                            className="rounded-md px-3 py-1.5 text-muted hover:text-foreground"
                          >
                            বাতিল
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </div>
  );
}
