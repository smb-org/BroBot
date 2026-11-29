import { afterEach, describe, expect, it, vi } from "vitest";

import { processAdPrewarning, refreshAdPrewarning, type AdScheduler } from "../../src/worker/ad-prewarning";
import { insertChannel, insertLoginIdentityAndSession } from "./fixtures";
import { TestD1Database } from "./test-d1";

/**
 * When the prewarning runs inside the Durable Object, it must never address the
 * channel object through its own binding. That would be a self-call: the input
 * gate queues the request behind the running alarm that is waiting on it.
 *
 * These tests pin down the rule by making the binding throw on access and
 * counting `idFromName` calls — they fail as soon as someone builds a stub
 * again instead of using the scheduler that was passed in.
 */
describe("ad prewarning in the channel object", () => {
  let database: TestD1Database;

  afterEach(() => { database.close(); });

  const idFromName = vi.fn();

  const environment = () => ({
    DB: database as unknown as D1Database,
    TWITCH_CLIENT_ID: "client",
    TWITCH_CLIENT_SECRET: "secret",
    CHANNEL: {
      idFromName,
      get: () => { throw new Error("Selbstaufruf auf das eigene Kanalobjekt"); },
    } as unknown as Env["CHANNEL"],
  });

  const noNetwork: typeof fetch = () => { throw new Error("Es darf kein Twitch-Aufruf entstehen."); };

  const schedulerStub = (): AdScheduler & { readonly reconciledScopes: (readonly string[] | undefined)[]; cleared: () => number } => {
    const reconciledScopes: (readonly string[] | undefined)[] = [];
    let cleared = 0;
    return {
      reconciledScopes,
      cleared: () => cleared,
      clear: () => { cleared += 1; return Promise.resolve(); },
      recordCompletion: () => Promise.resolve(),
      reconcileAfterRun: (_completion, grantedScopes) => {
        reconciledScopes.push(grantedScopes);
        if (grantedScopes?.length === 0) cleared += 1;
        return Promise.resolve();
      },
    };
  };

  it("clears the alarm through the scheduler passed in, not through the channel binding", async () => {
    database = new TestD1Database();
    idFromName.mockClear();
    await insertChannel(database, "kanal-a");
    // The broadcaster hasn't granted channel:read:ads: exactly the path
    // that wants to clear the alarm.
    await insertLoginIdentityAndSession(database, "kanal-a", ["channel:bot"]);
    await database.prepare(
      `INSERT INTO channel_modules (channel_id, module_id, enabled, settings)
       VALUES ('kanal-a', 'ads', 1, '{"automatic":"a","manual":"m","prewarning":true,"leadSeconds":60,"prewarningText":"gleich {ads.seconds}"}')`,
    ).run();

    const scheduler = schedulerStub();
    await processAdPrewarning(
      environment(),
      "kanal-a",
      Date.parse("2026-09-21T12:00:00.000Z"),
      "ausloeser-1",
      "2026-09-21T11:59:00.000Z",
      noNetwork,
      scheduler,
    );

    expect(idFromName).not.toHaveBeenCalled();
    expect(scheduler.cleared()).toBe(1);
    expect(scheduler.reconciledScopes).toEqual([[]]);

    const rows = await database.prepare(
      "SELECT code FROM event_log WHERE channel_id = 'kanal-a' ORDER BY rowid",
    ).all<{ code: string }>();
    expect(rows.results.map((row) => row.code)).toEqual(["ads.prewarning.scope_missing"]);
  });

  it("doesn't touch the channel binding either when the module is disabled", async () => {
    database = new TestD1Database();
    idFromName.mockClear();
    await insertChannel(database, "kanal-a");
    await insertLoginIdentityAndSession(database, "kanal-a", ["channel:read:ads"]);
    await database.prepare(
      "INSERT INTO channel_modules (channel_id, module_id, enabled, settings) VALUES ('kanal-a', 'ads', 0, '{}')",
    ).run();

    await processAdPrewarning(
      environment(),
      "kanal-a",
      Date.parse("2026-09-21T12:00:00.000Z"),
      "ausloeser-2",
      "2026-09-21T11:59:00.000Z",
      noNetwork,
      schedulerStub(),
    );

    expect(idFromName).not.toHaveBeenCalled();
  });

  it("stores an EventSub schedule fetch through the channel object before relying on its alarm", async () => {
    database = new TestD1Database();
    await insertChannel(database, "kanal-a");
    await insertLoginIdentityAndSession(database, "kanal-a", ["channel:read:ads"]);
    await database.prepare(
      `INSERT INTO channel_modules (channel_id, module_id, enabled, settings)
       VALUES ('kanal-a', 'ads', 1, '{"automatic":"a","manual":"m","prewarning":true,"leadSeconds":60,"prewarningText":"gleich {ads.seconds}"}')`,
    ).run();
    const schedule = {
      nextAdAt: "2026-09-21T12:05:00.000Z",
      duration: 60,
      lastAdAt: null,
      prerollFreeTime: 120,
      snoozeCount: 1,
      snoozeRefreshAt: null,
    };
    const storeAdSchedule = vi.fn().mockResolvedValue({ schedule, asOf: "2026-09-21T12:00:00.000Z" });
    const scheduleAdPrewarning = vi.fn().mockResolvedValue(undefined);
    const clearAdPrewarning = vi.fn().mockResolvedValue(undefined);
    const env = environment();
    const getAdScheduleGeneration = vi.fn().mockResolvedValue(0);
    (env as unknown as { CHANNEL: Env["CHANNEL"] }).CHANNEL = {
      idFromName: vi.fn(() => "kanal-a"),
      get: () => ({ storeAdSchedule, scheduleAdPrewarning, clearAdPrewarning, getAdScheduleGeneration }),
    } as unknown as Env["CHANNEL"];

    await refreshAdPrewarning(
      env,
      "kanal-a",
      "eventsub-online",
      "2026-09-21T12:00:00.000Z",
      noNetwork,
      { fetched: true, reason: null, detail: {}, schedule },
    );

    expect(getAdScheduleGeneration).toHaveBeenCalledOnce();
    expect(storeAdSchedule).toHaveBeenCalledWith(schedule, "2026-09-21T12:00:00.000Z", undefined, 0, undefined);
    expect(scheduleAdPrewarning).not.toHaveBeenCalled();
    expect(clearAdPrewarning).not.toHaveBeenCalled();
  });

  it("refreshes countdown data from EventSub while ad prewarning is disabled", async () => {
    database = new TestD1Database();
    await insertChannel(database, "kanal-a");
    await insertLoginIdentityAndSession(database, "kanal-a", ["channel:read:ads"]);
    await database.prepare(
      `INSERT INTO channel_modules (channel_id, module_id, enabled, settings)
       VALUES ('kanal-a', 'ads', 1, '{"automatic":"a","manual":"m","prewarningTextEnabled":false,"leadSeconds":60,"prewarningText":"gleich {ads.seconds}"}')`,
    ).run();
    const schedule = {
      nextAdAt: "2026-09-21T12:05:00.000Z",
      duration: 60,
      lastAdAt: "2026-09-21T11:59:00.000Z",
      prerollFreeTime: 120,
      snoozeCount: 1,
      snoozeRefreshAt: null,
    };
    const storeAdSchedule = vi.fn().mockResolvedValue({ schedule, asOf: "2026-09-21T12:00:00.000Z" });
    const clearAdPrewarning = vi.fn().mockResolvedValue(undefined);
    const scheduleAdPrewarning = vi.fn().mockResolvedValue(undefined);
    const env = environment();
    (env as unknown as { CHANNEL: Env["CHANNEL"] }).CHANNEL = {
      idFromName: vi.fn(() => "kanal-a"),
      get: () => ({ storeAdSchedule, clearAdPrewarning, scheduleAdPrewarning, getAdScheduleGeneration: vi.fn().mockResolvedValue(0) }),
    } as unknown as Env["CHANNEL"];

    await refreshAdPrewarning(
      env,
      "kanal-a",
      "eventsub-ad-start",
      "2026-09-21T12:00:00.000Z",
      noNetwork,
      { fetched: true, reason: null, detail: {}, schedule },
    );

    expect(storeAdSchedule).toHaveBeenCalledWith(schedule, "2026-09-21T12:00:00.000Z", undefined, 0, undefined);
    expect(clearAdPrewarning).toHaveBeenCalledOnce();
    expect(scheduleAdPrewarning).not.toHaveBeenCalled();
  });

});
