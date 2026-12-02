"use server";

import { and, eq, inArray, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db, withDbRetry } from "@/db/client";
import { plans, planTasks } from "@/db/schema";
import { requireUserId, isSuperAdmin } from "@/lib/session";
import { regenerateSchedule, todayFor } from "@/lib/schedule/service";
import { cycleEnd, round5 } from "@/lib/schedule/engine";
import { addDays, newId, planDataSchema, type PlanData } from "@/lib/plan/schema";

export async function setTaskDone(taskId: string, done: boolean) {
  const userId = await requireUserId();
  await withDbRetry(() =>
    db
      .update(planTasks)
      .set({ status: done ? "done" : "pending", completedAt: done ? new Date() : null })
      .where(and(eq(planTasks.id, taskId), eq(planTasks.userId, userId))),
  );
  revalidatePath("/dashboard");
  return { ok: true as const };
}

/** "I fell behind" — spread every missed study task over the remaining days from today. */
export async function rescheduleMissed(planId: string) {
  const userId = await requireUserId();
  const [plan] = await withDbRetry(() =>
    db
      .select()
      .from(plans)
      .where(and(eq(plans.id, planId), eq(plans.userId, userId), eq(plans.status, "active"))),
  );
  if (!plan) return { ok: false as const, error: "চলমান প্ল্যান পাওয়া যায়নি" };
  await regenerateSchedule(plan.id, userId, plan.planData, await todayFor(userId));
  revalidatePath("/dashboard");
  revalidatePath(`/planner/${planId}/schedule`);
  return { ok: true as const };
}

/**
 * "আজকের পড়া কমপ্লিট" — today ran out of time with some topics still pending. Whatever's left
 * today (the user already told us what's done via the checkboxes — that part is safe, it's
 * excluded from "remaining" below) moves to tomorrow onward: regenerateSchedule already treats a
 * topic's un-done minutes as still owed and repacks every pending study/revision task from `from`
 * forward, so calling it with `from = tomorrow` (instead of the usual `today`) is the whole
 * mechanism — nothing new to build. If today's leftover doesn't fit into tomorrow's own budget,
 * buildSchedule's ordinary bin-packing naturally bumps tomorrow's own excess to the day after,
 * and so on — exactly the one-day-at-a-time ripple the user described. Super_admin-only for now,
 * as a premium feature (same one-line-to-open-later pattern as the other such gates).
 */
export async function completeToday(planId: string) {
  const userId = await requireUserId();
  if (!(await isSuperAdmin(userId))) return { ok: false as const, error: "এই ফিচারটি এখনো শুধু সুপার অ্যাডমিনের জন্য" };

  const [plan] = await withDbRetry(() =>
    db.select().from(plans).where(and(eq(plans.id, planId), eq(plans.userId, userId), eq(plans.status, "active"))),
  );
  if (!plan) return { ok: false as const, error: "চলমান প্ল্যান পাওয়া যায়নি" };

  const today = await todayFor(userId);
  const tomorrow = addDays(today, 1);
  await regenerateSchedule(planId, userId, plan.planData, tomorrow);
  revalidatePath("/dashboard");
  revalidatePath(`/planner/${planId}/schedule`);
  revalidatePath("/planner/day");
  return { ok: true as const };
}

/**
 * Manually fix one day's (today or tomorrow's) study plan topic-by-topic — for when real class
 * durations are only known that morning or the night before, and the user needs to see and pick
 * exactly which topic each block of time goes to. Also doubles as the "study/revise during a
 * ব্রেক day" picker: a ব্রেক date isn't blocked here (see /planner/day), so the user can still add
 * a topic or do revision on a day they've otherwise taken off, without cancelling the break.
 * Replaces that day's pending study/revision tasks with the given topic+minutes choices and locks
 * them so the automatic engine never touches that day again.
 */
export async function planMyDay(
  planId: string,
  date: string,
  allocations: { subjectId: string; topicId: string; minutes: number }[]
) {
  const userId = await requireUserId();
  const [plan] = await withDbRetry(() =>
    db
      .select()
      .from(plans)
      .where(and(eq(plans.id, planId), eq(plans.userId, userId), eq(plans.status, "active"))),
  );
  if (!plan) return { ok: false as const, error: "চলমান প্ল্যান পাওয়া যায়নি" };

  const today = await todayFor(userId);
  const tomorrow = addDays(today, 1);
  if (date !== today && date !== tomorrow) return { ok: false as const, error: "শুধু আজ বা আগামীকালের জন্য সময় ঠিক করা যায়" };

  const data = plan.planData;
  if (date < data.startDate || date > cycleEnd(data)) return { ok: false as const, error: "এই তারিখ প্ল্যানের বাইরে" };

  const cleanAllocs = allocations.filter((a) => Number.isFinite(a.minutes) && a.minutes > 0);
  if (!cleanAllocs.length) return { ok: false as const, error: "অন্তত একটা টপিকের জন্য সময় দিন" };

  // Whether a picked topic still has real time left (study) or was already finished elsewhere
  // (revision) — a topic with nothing left over is logged as revision regardless of the date,
  // which is what makes picking an already-done topic on a ব্রেক day work correctly.
  const spoken = await withDbRetry(() =>
    db
      .select({ topicId: planTasks.topicId, minutes: sql<number>`sum(${planTasks.minutes})::int` })
      .from(planTasks)
      .where(
        and(
          eq(planTasks.planId, planId),
          inArray(planTasks.kind, ["study", "revision"]),
          sql`(${planTasks.status} = 'done' or (${planTasks.locked} = true and ${planTasks.date} <> ${date}))`
        )
      )
      .groupBy(planTasks.topicId),
  );
  const spokenBy = new Map(spoken.map((s) => [s.topicId, s.minutes]));

  const newTasks: (typeof planTasks.$inferInsert)[] = [];
  let sort = 0;
  for (const alloc of cleanAllocs) {
    const subject = data.subjects.find((s) => s.id === alloc.subjectId);
    const topic = subject?.topics.find((t) => t.id === alloc.topicId);
    if (!subject || !topic) continue;
    const remaining = topic.estimatedMinutes - (spokenBy.get(topic.id) ?? 0);
    newTasks.push({
      planId,
      userId,
      date,
      kind: remaining > 0 ? "study" : "revision",
      subjectId: subject.id,
      topicId: topic.id,
      subjectName: subject.name,
      title: topic.name,
      minutes: round5(alloc.minutes),
      part: 1,
      parts: 1,
      sort: sort++,
      locked: true,
    });
  }
  if (!newTasks.length) return { ok: false as const, error: "এই টপিকগুলো প্ল্যানে পাওয়া যায়নি" };

  await withDbRetry(() =>
    db.transaction(async (tx) => {
      await tx
        .delete(planTasks)
        .where(
          and(
            eq(planTasks.planId, planId),
            eq(planTasks.date, date),
            inArray(planTasks.kind, ["study", "revision"]),
            eq(planTasks.status, "pending")
          )
        );
      await tx.insert(planTasks).values(newTasks);
    }),
  );
  // Rebalance every other day around the newly fixed one: topics the user pulled into this day
  // must not also appear later, and anything the auto-engine had put here that the user dropped
  // must move to another day instead of silently disappearing.
  await regenerateSchedule(planId, userId, data, today);

  revalidatePath("/dashboard");
  revalidatePath(`/planner/${planId}/schedule`);
  revalidatePath("/planner/day");
  return { ok: true as const };
}

/**
 * Adds a brand-new topic to the plan on the fly — for the day-planner's "টপিক তালিকায় নেই" case,
 * most notably picking up something new to study/revise on a ব্রেক day that was never part of the
 * original syllabus. Either drops the topic into an existing subject (subjectId) or spins up a
 * whole new subject first (newSubjectName) — never both. Writes straight to the plan (so it shows
 * up in the normal editor too, not just today) and re-runs regenerateSchedule immediately so its
 * minutes are properly accounted for even if the caller never goes on to planMyDay() it for today.
 * Returns the new {subjectId, topicId} so the caller can fold it into that day's picks right away.
 */
export async function addAdHocTopic(
  planId: string,
  input: { subjectId?: string; newSubjectName?: string; topicName: string; minutes: number }
) {
  const userId = await requireUserId();
  const [plan] = await withDbRetry(() =>
    db
      .select()
      .from(plans)
      .where(and(eq(plans.id, planId), eq(plans.userId, userId), eq(plans.status, "active"))),
  );
  if (!plan) return { ok: false as const, error: "চলমান প্ল্যান পাওয়া যায়নি" };

  const topicName = input.topicName.trim();
  if (!topicName) return { ok: false as const, error: "টপিকের নাম দিন" };
  const minutes = Math.round(Number(input.minutes));
  if (!Number.isFinite(minutes)) return { ok: false as const, error: "সময় ঠিক নয়" };

  const data: PlanData = structuredClone(plan.planData);
  let subject = input.subjectId ? data.subjects.find((s) => s.id === input.subjectId) : undefined;

  if (!subject) {
    const newSubjectName = input.newSubjectName?.trim();
    if (!newSubjectName) return { ok: false as const, error: "বিষয়ের নাম দিন" };
    subject = { id: newId(), name: newSubjectName, course: "", priority: 3, weekdays: [], mandatory: false, topics: [] };
    data.subjects.push(subject);
  }

  const topic = { id: newId(), name: topicName, difficulty: "medium" as const, estimatedMinutes: minutes };
  subject.topics.push(topic);

  const parsed = planDataSchema.safeParse(data);
  if (!parsed.success) return { ok: false as const, error: parsed.error.issues[0]?.message ?? "তথ্য সঠিক নয়" };

  await withDbRetry(() =>
    db.update(plans).set({ planData: parsed.data, updatedAt: new Date() }).where(eq(plans.id, planId)),
  );
  await regenerateSchedule(planId, userId, parsed.data, await todayFor(userId));

  revalidatePath("/dashboard");
  revalidatePath(`/planner/${planId}`);
  revalidatePath(`/planner/${planId}/schedule`);
  revalidatePath("/planner/day");
  return { ok: true as const, subjectId: subject.id, subjectName: subject.name, topicId: topic.id, topicName: topic.name, minutes };
}

export type MoveTaskResult =
  | { ok: true; movedTo: string }
  | { ok: false; error: string }
  | {
      ok: false;
      warning: true;
      message: string;
      projectedMinutes: number;
      budgetMinutes: number;
      suggestedDate: string | null;
    };

/**
 * Moves a single pending study/revision task from its current date to any other valid date — the
 * user's own "Reschedule / Move" action, not limited to today/tomorrow (unlike planMyDay). The
 * moved row is locked onto its new date (so regenerateSchedule never re-places it and its minutes
 * count as already "spoken for" for that topic), then regenerateSchedule rebuilds every other
 * pending day from today forward — exactly the same single mechanism every other mutation here
 * reuses, so there's no risk of the topic ending up duplicated on two days.
 * Pass `force: true` (after the caller has shown the overload warning this returns) to move anyway.
 */
export async function moveTask(
  taskId: string,
  newDate: string,
  opts?: { force?: boolean }
): Promise<MoveTaskResult> {
  const userId = await requireUserId();
  const [task] = await withDbRetry(() =>
    db.select().from(planTasks).where(and(eq(planTasks.id, taskId), eq(planTasks.userId, userId))),
  );
  if (!task) return { ok: false, error: "টাস্ক পাওয়া যায়নি" };
  if (task.kind !== "study" && task.kind !== "revision") {
    return { ok: false, error: "শুধু পড়া বা রিভিশনের টাস্ক স্থানান্তর করা যায়" };
  }
  if (task.status === "done") return { ok: false, error: "শেষ হওয়া টাস্ক স্থানান্তর করা যায় না" };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(newDate)) return { ok: false, error: "তারিখ সঠিক নয়" };

  const [plan] = await withDbRetry(() =>
    db.select().from(plans).where(and(eq(plans.id, task.planId), eq(plans.userId, userId), eq(plans.status, "active"))),
  );
  if (!plan) return { ok: false, error: "চলমান প্ল্যান পাওয়া যায়নি" };
  const data = plan.planData;

  const today = await todayFor(userId);
  if (newDate < today) return { ok: false, error: "অতীতের কোনো তারিখে পড়া সরানো যায় না" };
  if (newDate < data.startDate || newDate > cycleEnd(data)) return { ok: false, error: "এই তারিখ প্ল্যানের বাইরে" };
  if (newDate === task.date) return { ok: true, movedTo: newDate };

  const budget = data.dailyStudyMinutes || 0;
  if (budget > 0 && !opts?.force) {
    const rangeEnd = addDays(newDate, 14) > cycleEnd(data) ? cycleEnd(data) : addDays(newDate, 14);
    const sums = await withDbRetry(() =>
      db
        .select({ date: planTasks.date, minutes: sql<number>`sum(${planTasks.minutes})::int` })
        .from(planTasks)
        .where(
          and(
            eq(planTasks.planId, task.planId),
            inArray(planTasks.kind, ["study", "revision", "habit"]),
            sql`${planTasks.date} between ${newDate} and ${rangeEnd}`
          )
        )
        .groupBy(planTasks.date),
    );
    const sumByDate = new Map(sums.map((s) => [s.date, s.minutes]));
    const already = sumByDate.get(newDate) ?? 0;
    const projected = already + task.minutes;

    if (projected > budget) {
      let suggestedDate: string | null = null;
      for (let d = addDays(newDate, 1); d <= rangeEnd; d = addDays(d, 1)) {
        if ((sumByDate.get(d) ?? 0) + task.minutes <= budget) {
          suggestedDate = d;
          break;
        }
      }
      return {
        ok: false,
        warning: true,
        message: `${newDate} তারিখে ইতিমধ্যে ${already} মিনিট পড়া ঠিক করা আছে — এই টপিক যোগ করলে মোট ${projected} মিনিট হবে, যেখানে দৈনিক লক্ষ্য ${budget} মিনিট।`,
        projectedMinutes: projected,
        budgetMinutes: budget,
        suggestedDate,
      };
    }
  }

  await withDbRetry(() =>
    db.update(planTasks).set({ date: newDate, locked: true }).where(and(eq(planTasks.id, taskId), eq(planTasks.userId, userId))),
  );
  await regenerateSchedule(task.planId, userId, data, today);

  revalidatePath("/dashboard");
  revalidatePath(`/planner/${task.planId}/schedule`);
  revalidatePath("/planner/day");
  revalidatePath("/revision");
  return { ok: true, movedTo: newDate };
}

/** Un-fix a manually planned day — removes its locked tasks and lets the automatic engine take it back over. */
export async function unlockDay(planId: string, date: string) {
  const userId = await requireUserId();
  const [plan] = await withDbRetry(() =>
    db
      .select()
      .from(plans)
      .where(and(eq(plans.id, planId), eq(plans.userId, userId), eq(plans.status, "active"))),
  );
  if (!plan) return { ok: false as const, error: "চলমান প্ল্যান পাওয়া যায়নি" };

  await withDbRetry(() =>
    db
      .delete(planTasks)
      .where(
        and(
          eq(planTasks.planId, planId),
          eq(planTasks.date, date),
          inArray(planTasks.kind, ["study", "revision"]),
          eq(planTasks.locked, true),
          eq(planTasks.status, "pending")
        )
      ),
  );

  const today = await todayFor(userId);
  await regenerateSchedule(planId, userId, plan.planData, date < today ? today : date);
  revalidatePath("/dashboard");
  revalidatePath(`/planner/${planId}/schedule`);
  revalidatePath("/planner/day");
  return { ok: true as const };
}
