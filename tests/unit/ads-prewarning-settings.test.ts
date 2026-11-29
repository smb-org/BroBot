import { describe, expect, it, vi } from "vitest";

import { adsModule } from "../../src/modules/ads";
import { refreshAdPrewarningAlarm, type AdPrewarningScheduler } from "../../src/modules/ads/adapters/prewarning-alarm";
import type { AdsSchedule } from "../../src/modules/ads/contracts";

const databaseFor = (settings: Readonly<Record<string, unknown>>): D1Database => ({
  prepare: (query: string) => {
    const statement = {
      bind: () => statement,
      first: () => Promise.resolve(query.includes("FROM channel_modules")
        ? { enabled: 1, settings: JSON.stringify(settings) }
        : { language: "en" }),
    };
    return statement;
  },
} as unknown as D1Database);

const reconcile = async (
  settings: Readonly<Record<string, unknown>>,
  schedule: AdsSchedule,
  asOf: string,
  scheduler: AdPrewarningScheduler,
): Promise<void> => {
  const DB = databaseFor(settings);
  await refreshAdPrewarningAlarm(
    { DB } as unknown as Env,
    "kanal-a",
    schedule,
    () => Promise.resolve(true),
    scheduler,
    ["channel:read:ads"],
    asOf,
  );
};

describe("ads prewarning settings reconciliation", () => {
  it("schedules the five-minute card after enabling cards for a break eight minutes away", async () => {
    const now = "2026-09-24T12:00:00.000Z";
    const schedule = vi.fn<AdPrewarningScheduler["schedule"]>().mockResolvedValue(undefined);
    const clear = vi.fn<AdPrewarningScheduler["clear"]>().mockResolvedValue(undefined);

    await reconcile({
      automatic: "auto", manual: "manual", prewarningTextEnabled: false,
      overlayCardsEnabled: true, overlayCardMarks: [5, 1], overlayCardText: "Ad in {ads.minutes} minutes.",
    }, {
      nextAdAt: "2026-09-24T12:08:00.000Z", duration: 60, lastAdAt: null,
      prerollFreeTime: 120, snoozeCount: 0, snoozeRefreshAt: null,
    }, now, { schedule, clear });

    expect(schedule).toHaveBeenCalledWith(Date.parse("2026-09-24T12:03:00.000Z"));
    expect(clear).not.toHaveBeenCalled();
  });

  it("keeps an overdue chat warning scheduled when the same break refresh arrives 59 seconds before start", async () => {
    const now = "2026-09-24T12:00:00.000Z";
    const schedule = vi.fn<AdPrewarningScheduler["schedule"]>().mockResolvedValue(undefined);
    const clear = vi.fn<AdPrewarningScheduler["clear"]>().mockResolvedValue(undefined);

    await reconcile({
      automatic: "auto", manual: "manual", leadSeconds: 60,
      prewarningTextEnabled: true, prewarningText: "Ad in {ads.seconds} seconds.",
      overlayCardsEnabled: false,
    }, {
      nextAdAt: "2026-09-24T12:00:59.000Z", duration: 60, lastAdAt: null,
      prerollFreeTime: 120, snoozeCount: 0, snoozeRefreshAt: null,
    }, now, { schedule, clear });

    expect(schedule).toHaveBeenCalledWith(Date.parse("2026-09-24T11:59:59.000Z"));
    expect(clear).not.toHaveBeenCalled();
  });

  it("runs the reconciliation after a settings save through a registered module alarm", () => {
    const hook = adsModule.settingsChangedAlarm;

    expect(hook).toBeDefined();
    expect(adsModule.alarms?.map(({ key }) => key)).toContain(hook?.handlerKey);
  });
});
