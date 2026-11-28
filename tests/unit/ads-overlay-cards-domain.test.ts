import { describe, expect, it } from "vitest";

import {
  adBreakOverOperationId,
  adCardOperationId,
  adsReminderTasksForSchedule,
  earliestPendingAdsReminderAt,
  pendingAdsReminderTasks,
  renderAdCardText,
} from "../../src/modules/ads/domain";
import { adsSettingsForLanguage, adsSettingsSchema } from "../../src/modules/ads/contracts";

const at = Date.parse("2026-09-21T12:00:00.000Z");
const nextAdAt = "2026-09-21T12:10:00.000Z";

const baseSettings = () => adsSettingsSchema.parse({
  automatic: "auto",
  manual: "manual",
  prewarningTextEnabled: false,
  overlayCardsEnabled: true,
  overlayCardText: "Ad in {ads.minutes} minutes",
  breakOverCardEnabled: true,
  breakOverCardText: "Ad break over after {ads.duration} seconds",
});

describe("ad overlay card scheduling", () => {
  it("schedules the default five and one minute marks with stable schedule-specific ids", () => {
    const settings = baseSettings();
    const tasks = adsReminderTasksForSchedule(settings, { nextAdAt, lastAdAt: null });

    expect(tasks.filter((task) => task.kind === "card").map(({ minutes, operationId }) => [minutes, operationId]))
      .toEqual([[5, "ads-card:2026-09-21T12:10:00.000Z:5"], [1, "ads-card:2026-09-21T12:10:00.000Z:1"]]);
    expect(earliestPendingAdsReminderAt(settings, { nextAdAt, lastAdAt: null }, at)).toBe(at + 5 * 60_000);
  });

  it("normalizes custom marks and schedules their earliest still-pending mark", () => {
    const settings = adsSettingsSchema.parse({
      automatic: "auto", manual: "manual", prewarningTextEnabled: false,
      overlayCardsEnabled: true, overlayCardMarks: [2, 4, 2], overlayCardText: "{ads.minutes}",
    });

    expect(settings.overlayCardMarks).toEqual([4, 2]);
    expect(pendingAdsReminderTasks(settings, { nextAdAt, lastAdAt: null }, at).map((task) => task.dueAtMs))
      .toEqual([at + 6 * 60_000, at + 8 * 60_000]);
  });

  it("skips a mark that is already too late when a schedule arrives", () => {
    const settings = baseSettings();
    const imminentSchedule = { nextAdAt: "2026-09-21T12:04:59.000Z", lastAdAt: null };

    expect(pendingAdsReminderTasks(settings, imminentSchedule, at).filter((task) => task.kind === "card").map((task) => task.minutes))
      .toEqual([1]);
  });

  it("keeps a chat warning eligible when a same-break refresh arrives after its mark", () => {
    const settings = adsSettingsSchema.parse({
      automatic: "auto", manual: "manual", leadSeconds: 60,
      prewarningTextEnabled: true, prewarningText: "Ad in {ads.seconds}",
      overlayCardsEnabled: true, overlayCardMarks: [5, 1], overlayCardText: "Ad in {ads.minutes}",
    });
    const refreshedSchedule = { nextAdAt: new Date(at + 59_000).toISOString(), lastAdAt: null };

    expect(pendingAdsReminderTasks(settings, refreshedSchedule, at)).toEqual([
      { kind: "chat", dueAtMs: at - 1_000, nextAdAt: refreshedSchedule.nextAdAt },
    ]);
    expect(earliestPendingAdsReminderAt(settings, refreshedSchedule, at)).toBe(at - 1_000);
  });

  it("keeps a pending chat retry on a refreshed break until five seconds before start", () => {
    const settings = adsSettingsSchema.parse({
      automatic: "auto", manual: "manual", leadSeconds: 60,
      prewarningTextEnabled: true, prewarningText: "Ad in {ads.seconds}",
      overlayCardsEnabled: false,
    });
    const refreshedSchedule = { nextAdAt: new Date(at + 59_000).toISOString(), lastAdAt: null };

    expect(earliestPendingAdsReminderAt(settings, refreshedSchedule, at)).toBe(at - 1_000);
    expect(pendingAdsReminderTasks(settings, refreshedSchedule, at + 54_001)).toEqual([]);
  });

  it("cancels marks once the scheduled break has started", () => {
    const settings = baseSettings();
    const schedule = { nextAdAt, lastAdAt: "2026-09-21T12:10:01.000Z" };

    expect(adsReminderTasksForSchedule(settings, schedule)).toEqual([]);
  });

  it("replans to new mark times after snooze or reschedule and ignores an old schedule identity", () => {
    const settings = baseSettings();
    const original = adsReminderTasksForSchedule(settings, { nextAdAt, lastAdAt: null });
    const snoozed = adsReminderTasksForSchedule(settings, { nextAdAt: "2026-09-21T12:20:00.000Z", lastAdAt: null });
    const rescheduled = adsReminderTasksForSchedule(settings, { nextAdAt: "2026-09-21T12:15:00.000Z", lastAdAt: null });
    const originalCardId = original.flatMap((task) => task.kind === "card" ? [task.operationId] : [])[0];

    expect(snoozed.find((task) => task.kind === "card" && task.minutes === 5)?.dueAtMs).toBe(at + 15 * 60_000);
    expect(rescheduled.flatMap((task) => task.kind === "card" && task.minutes === 5 ? [task.operationId] : [])[0])
      .toBe("ads-card:2026-09-21T12:15:00.000Z:5");
    expect(rescheduled.some((task) => task.kind === "card" && task.operationId === originalCardId)).toBe(false);
  });

  it("renders the minute variable and stable break-over operation ids", () => {
    expect(renderAdCardText("Ad in {ads.minutes} minutes ({ads.seconds}s); break {ads.duration}s", 5))
      .toBe("Ad in 5 minutes (300s); break 90s");
    expect(renderAdCardText("Ad in {ads.minutes} minutes", 5, { seconds: 299, duration: 60 }))
      .toBe("Ad in 5 minutes");
    expect(adCardOperationId(nextAdAt, 5)).toBe("ads-card:2026-09-21T12:10:00.000Z:5");
    expect(adBreakOverOperationId("2026-09-21T12:10:00.000Z")).toBe("ads-break-over:2026-09-21T12:10:00.000Z");
  });

  it("uses bilingual card defaults and rejects an empty mark list while enabled", () => {
    expect(adsSettingsForLanguage("de").overlayCardText).toBe("Werbung in {ads.minutes} Minuten. Bin gleich zurück!");
    expect(adsSettingsForLanguage("en").overlayCardText).toBe("Ad break in {ads.minutes} minutes. Be right back!");
    expect(adsSettingsForLanguage("de").breakOverCardText).toBe("Werbepause vorbei nach {ads.duration} Sekunden. Danke fürs Warten!");
    expect(adsSettingsForLanguage("en").breakOverCardText).toBe("Ad break over after {ads.duration} seconds. Thanks for waiting!");
    expect(adsSettingsForLanguage("de").overlayCardMarks).toEqual([5, 1]);
    expect(adsSettingsForLanguage("en").overlayCardsEnabled).toBe(false);
    expect(adsSettingsForLanguage("en").breakOverCardEnabled).toBe(false);
    expect(adsSettingsSchema.safeParse({
      automatic: "auto", manual: "manual", overlayCardsEnabled: true, overlayCardMarks: [],
    }).success).toBe(false);
    expect(adsSettingsSchema.safeParse({
      automatic: "auto", manual: "manual", overlayCardsEnabled: true, overlayCardMarks: [5], overlayCardText: "",
    }).success).toBe(false);
    expect(adsSettingsSchema.safeParse({
      automatic: "auto", manual: "manual", breakOverCardEnabled: true, breakOverCardText: "",
    }).success).toBe(false);
    expect(adsSettingsSchema.safeParse({
      automatic: "auto", manual: "manual", overlayCardText: "x".repeat(201),
    }).success).toBe(false);
  });
});
