import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getChannelModuleForChannel: vi.fn(),
  moduleBroadcasterScopeState: vi.fn(),
  getAdSchedule: vi.fn(),
  writeModuleDiagnostics: vi.fn(),
  getBotIdentity: vi.fn(),
  getAppAccessToken: vi.fn(),
}));

vi.mock("../../src/worker/db/channel-modules", () => ({ getChannelModuleForChannel: mocks.getChannelModuleForChannel }));
vi.mock("../../src/worker/module-scopes", () => ({ moduleBroadcasterScopeState: mocks.moduleBroadcasterScopeState }));
vi.mock("../../src/modules/ads/adapters/ad-schedule", () => ({ getAdSchedule: mocks.getAdSchedule }));
vi.mock("../../src/worker/event-log", () => ({ writeModuleDiagnostics: mocks.writeModuleDiagnostics }));
vi.mock("../../src/worker/db/bot-identity", () => ({ getBotIdentity: mocks.getBotIdentity }));
vi.mock("../../src/worker/app-token", () => ({ getAppAccessToken: mocks.getAppAccessToken }));

import type { AdSchedule, AdScheduleResult } from "../../src/modules/ads/adapters/ad-schedule";
import { refreshAdPrewarning, scheduleAdBreakOverCard } from "../../src/worker/ad-prewarning";
import { ChannelObject } from "../../src/worker/durable/ChannelObject";
import { AUTOMATED_CHAT_OUTPUT_LAST_ATTEMPT_STORAGE_KEY } from "../../src/worker/durable/automated-chat-output";

type StorageDouble = {
  values: Map<string, unknown>;
  alarm: number | null;
  get: ReturnType<typeof vi.fn>;
  list: ReturnType<typeof vi.fn>;
  getAlarm: ReturnType<typeof vi.fn>;
  setAlarm: ReturnType<typeof vi.fn>;
  deleteAlarm: ReturnType<typeof vi.fn>;
};

const storageOf = (object: ChannelObject): StorageDouble =>
  (object as unknown as { ctx: { storage: StorageDouble } }).ctx.storage;

/** Minimal ChannelObject double: only what scheduleAdPrewarning()/alarm() touch. */
const objectFor = (channelId: string, options: {
  failAdsSettingsQuery?: () => boolean;
  values?: Map<string, unknown>;
} = {}): ChannelObject => {
  let transactionQueue = Promise.resolve();
  const values = options.values ?? new Map<string, unknown>();
  const storage: StorageDouble = {
    values,
    alarm: null,
    get: vi.fn((key: string) => Promise.resolve(values.get(key))),
    list: vi.fn(() => Promise.resolve(new Map())),
    getAlarm: vi.fn(() => Promise.resolve(storage.alarm)),
    setAlarm: vi.fn((alarm: number) => { storage.alarm = alarm; }),
    deleteAlarm: vi.fn(() => { storage.alarm = null; }),
  };
  const state = {
    id: { name: channelId },
    setWebSocketAutoResponse: vi.fn(),
    getWebSockets: vi.fn(() => []),
    storage: {
      ...storage,
      put: vi.fn((key: string, value: unknown) => { values.set(key, value); return Promise.resolve(); }),
      delete: vi.fn((key: string) => { values.delete(key); return Promise.resolve(true); }),
      transaction: vi.fn(async <T>(closure: (transaction: {
        get: <Value>(key: string) => Promise<Value | undefined>;
        put: (key: string, value: unknown) => Promise<void>;
        delete: (key: string) => Promise<boolean>;
      }) => Promise<T>) => {
        const predecessor = transactionQueue;
        let release!: () => void;
        transactionQueue = new Promise<void>((resolve) => { release = resolve; });
        await predecessor;
        try {
          return await closure({
            get: <Value>(key: string) => Promise.resolve(values.get(key) as Value | undefined),
            put: (key: string, value: unknown) => { values.set(key, value); return Promise.resolve(); },
            delete: (key: string) => Promise.resolve(values.delete(key)),
          });
        } finally {
          release();
        }
      }),
      transactionSync: <T>(closure: () => T): T => closure(),
      sql: { exec: () => ({ toArray: () => [], one: () => undefined }) },
      kv: {
        get: vi.fn((key: string) => values.get(key)),
        put: vi.fn((key: string, value: unknown) => { values.set(key, value); }),
        delete: vi.fn((key: string) => values.delete(key)),
      },
    },
  } as unknown as DurableObjectState;
  // A no-op D1 stub: this test never asserts on countdown-overlay caching,
  // but storeAdSchedule() unconditionally reaches for it, and a `db.prepare`
  // that's actually callable keeps that path quiet instead of logging its
  // own (caught, harmless) D1 errors on every alarm() run below.
  const prepare = (query: string) => {
    const prepared = {
      bind: () => prepared,
      all: () => Promise.resolve({ results: [] }),
      first: async () => {
        if (query.includes("FROM channel_modules")) {
          if (options.failAdsSettingsQuery?.() === true) throw new Error("Ads settings are temporarily unavailable.");
          const record = await mocks.getChannelModuleForChannel(channelId, "ads") as { enabled: boolean; settings: string } | null;
          return record == null ? null : { enabled: record.enabled ? 1 : 0, settings: record.settings };
        }
        if (query.includes("FROM twitch_login_identity")) {
          return { status: "connected", scopes_json: '["channel:read:ads"]' };
        }
        if (query.includes("FROM channels")) return { language: "en" };
        return null;
      },
      run: () => Promise.resolve({ success: true }),
    };
    return prepared;
  };
  const object = Object.create(ChannelObject.prototype) as ChannelObject;
  (object as unknown as { ctx: DurableObjectState }).ctx = state;
  (object as unknown as { env: Env }).env = { DB: { prepare } as unknown as D1Database } as Env;
  (object as unknown as { adScheduleRefresh: Promise<unknown> | null }).adScheduleRefresh = null;
  (object as unknown as { adScheduleRefreshStartedAt: number }).adScheduleRefreshStartedAt = 0;
  (object as unknown as { adScheduleRefreshGeneration: number }).adScheduleRefreshGeneration = 0;
  (object as unknown as { adScheduleOperationQueue: Promise<void> }).adScheduleOperationQueue = Promise.resolve();
  (object as unknown as { recentlyBoundOverlayTokenIds: Set<string> }).recentlyBoundOverlayTokenIds = new Set();
  return object;
};

describe("ad prewarning retry through ChannelObject.alarm()", () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("retries a pre-POST failure at a short delay so the warning still lands before the ad, without a duplicate send once the first POST happened", async () => {
    vi.useFakeTimers();
    const dueAt = Date.parse("2026-09-24T12:03:00.000Z");
    vi.setSystemTime(dueAt);
    const schedule: AdSchedule = {
      nextAdAt: "2026-09-24T12:04:00.000Z", // dueAt + 60s lead
      duration: 60,
      lastAdAt: null,
      prerollFreeTime: 120,
      snoozeCount: 0,
      snoozeRefreshAt: null,
    };
    mocks.getChannelModuleForChannel.mockResolvedValue({
      channelId: "kanal-a",
      moduleId: "ads",
      enabled: true,
      revision: 1,
      settings: JSON.stringify({
        automatic: "Automatic ad message",
        manual: "Manual ad message",
        prewarning: true,
        leadSeconds: 60,
        prewarningText: "Ad in {ads.seconds}",
      }),
    });
    mocks.moduleBroadcasterScopeState.mockResolvedValue({ required: ["channel:read:ads"], missing: [] });
    mocks.getAdSchedule.mockResolvedValue({ fetched: true, reason: null, detail: {}, schedule });
    mocks.writeModuleDiagnostics.mockResolvedValue([]);
    mocks.getBotIdentity.mockRejectedValueOnce(new Error("D1 temporarily unavailable"))
      .mockResolvedValue({ userId: "bot-1" });
    mocks.getAppAccessToken.mockResolvedValue("app-token");
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      data: [{ is_sent: true, message_id: "message-1" }],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const object = objectFor("kanal-a");
    const storage = storageOf(object);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await object.scheduleAdPrewarning(dueAt);

      // T: identity lookup fails before the POST. The claim stays free and no
      // request goes out; the occurrence is rescheduled at a short delay
      // instead of the generic 60s+ backoff.
      await object.alarm();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(mocks.getBotIdentity).toHaveBeenCalledTimes(1);
      expect(storage.values.get("channel:alarm_schedule")).toMatchObject({
        ad_prewarning: { deadline: dueAt, nextAttemptAt: dueAt + 5_000, failures: 1 },
      });
      expect(errorLog).toHaveBeenCalled();

      // T + 5s: still well inside the 60s lead (decideAdPrewarning's too_late
      // cutoff is 5s before the ad), so the retry sends the warning.
      vi.setSystemTime(dueAt + 5_000);
      await object.alarm();
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(mocks.getBotIdentity).toHaveBeenCalledTimes(2);
      expect(storage.values.get("channel:alarm_schedule")).toMatchObject({
        "module:belabox:poll": { deadline: dueAt + 5_000, handler: "module:belabox:poll" },
      });
      expect(mocks.writeModuleDiagnostics.mock.calls.at(-1)?.[5]).toMatchObject([
        { code: "ads.prewarning.announced" },
        { code: "host.chat.sent" },
      ]);

      // A stray re-trigger of the same occurrence after the first POST
      // already went out must not send a second message: the persisted send
      // claim or the durable done record rejects it, without a duplicate diagnostic.
      const diagnosticWrites = mocks.writeModuleDiagnostics.mock.calls.length;
      await object.scheduleAdPrewarning(dueAt);
      await object.alarm();
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(mocks.writeModuleDiagnostics.mock.calls).toHaveLength(diagnosticWrites);
    } finally {
      errorLog.mockRestore();
    }
  });

  it("sends the five-minute card from the shared alarm and re-arms for the one-minute mark", async () => {
    vi.useFakeTimers();
    const dueAt = Date.parse("2026-09-24T12:00:00.000Z");
    const nextAdAt = new Date(dueAt + 5 * 60_000).toISOString();
    vi.setSystemTime(dueAt);
    mocks.getChannelModuleForChannel.mockResolvedValue({
      channelId: "kanal-a", moduleId: "ads", enabled: true, revision: 1,
      settings: JSON.stringify({ automatic: "auto", manual: "manual", prewarningTextEnabled: false,
        prewarningText: "", overlayCardsEnabled: true, overlayCardMarks: [5, 1],
        overlayCardText: "Ad break in {ads.minutes} minutes." }),
    });
    mocks.moduleBroadcasterScopeState.mockResolvedValue({ required: ["channel:read:ads"], missing: [] });
    mocks.writeModuleDiagnostics.mockResolvedValue([]);
    mocks.getAdSchedule.mockResolvedValue({ fetched: true, reason: null, detail: {}, schedule: {
      nextAdAt, duration: 60, lastAdAt: null, prerollFreeTime: 120, snoozeCount: 0, snoozeRefreshAt: null,
    } satisfies AdSchedule });
    const object = objectFor("kanal-a");
    const enqueue = vi.fn().mockResolvedValue("enqueued");
    (object as unknown as { enqueueOverlayAlert: typeof enqueue }).enqueueOverlayAlert = enqueue;

    await object.scheduleAdPrewarning(dueAt);
    await object.alarm();

    expect(enqueue).toHaveBeenCalledWith("ads-card:2026-09-24T12:05:00.000Z:5", {
      text: "Ad break in 5 minutes.", durationSeconds: 5, volumePercent: 0,
    });
    expect(storageOf(object).values.get("channel:alarm_schedule")).toMatchObject({
      ad_prewarning: { deadline: dueAt + 4 * 60_000 },
    });
  });

  it("keeps an overdue chat mark after a delayed one-minute card alarm", async () => {
    vi.useFakeTimers();
    const cardDueAt = Date.parse("2026-09-24T12:00:00.000Z");
    const chatDueAt = cardDueAt + 10_000;
    const nextAdAt = new Date(cardDueAt + 60_000).toISOString();
    vi.setSystemTime(cardDueAt + 11_000);
    mocks.getChannelModuleForChannel.mockResolvedValue({
      channelId: "kanal-a", moduleId: "ads", enabled: true, revision: 1,
      settings: JSON.stringify({ automatic: "auto", manual: "manual", leadSeconds: 50,
        prewarningTextEnabled: true, prewarningText: "Ad in {ads.seconds} seconds.",
        overlayCardsEnabled: true, overlayCardMarks: [1], overlayCardText: "Ad in {ads.minutes} minutes." }),
    });
    mocks.moduleBroadcasterScopeState.mockResolvedValue({ required: ["channel:read:ads"], missing: [] });
    mocks.writeModuleDiagnostics.mockResolvedValue([]);
    mocks.getAdSchedule.mockResolvedValue({ fetched: true, reason: null, detail: {}, schedule: {
      nextAdAt, duration: 60, lastAdAt: null, prerollFreeTime: 120, snoozeCount: 0, snoozeRefreshAt: null,
    } satisfies AdSchedule });
    mocks.getBotIdentity.mockResolvedValue({ userId: "bot-1" });
    mocks.getAppAccessToken.mockResolvedValue("app-token");
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      data: [{ is_sent: true, message_id: "message-delayed" }],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const object = objectFor("kanal-a");
    const enqueue = vi.fn().mockResolvedValue("enqueued");
    (object as unknown as { enqueueOverlayAlert: typeof enqueue }).enqueueOverlayAlert = enqueue;

    await object.scheduleAdPrewarning(cardDueAt);
    await object.alarm();

    expect(enqueue).toHaveBeenCalledOnce();
    expect(enqueue).toHaveBeenCalledWith("ads-card:2026-09-24T12:01:00.000Z:1", {
      text: "Ad in 1 minutes.", durationSeconds: 5, volumePercent: 0,
    });
    // The delayed alarm wakes after the chat mark too, so it handles both
    // overdue tasks in one run instead of leaving the chat mark behind.
    expect(chatDueAt).toBeLessThan(Date.now());
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(mocks.writeModuleDiagnostics.mock.calls.at(-1)?.[5]).toMatchObject([
      { code: "ads.prewarning.announced" },
      { code: "host.chat.sent" },
    ]);
    expect(storageOf(object).values.get("channel:alarm_schedule")).not.toHaveProperty("ad_prewarning");
  });

  it("keeps a newly enabled one-minute card when settings change during the five-minute chat send", async () => {
    vi.useFakeTimers();
    const dueAt = Date.parse("2026-09-24T12:00:00.000Z");
    const nextAdAt = new Date(dueAt + 5 * 60_000).toISOString();
    const cardDueAt = dueAt + 4 * 60_000;
    vi.setSystemTime(dueAt);
    let currentSettings = {
      automatic: "auto", manual: "manual", leadSeconds: 300,
      prewarningTextEnabled: true, prewarningText: "Ad in {ads.seconds} seconds.",
      overlayCardsEnabled: false, overlayCardMarks: [5, 1], overlayCardText: "Ad in {ads.minutes} minutes.",
    };
    let settingsRevision = 1;
    mocks.getChannelModuleForChannel.mockImplementation(() => Promise.resolve({
      channelId: "kanal-a", moduleId: "ads", enabled: true, revision: settingsRevision,
      settingsRevision, settings: JSON.stringify(currentSettings),
    }));
    mocks.moduleBroadcasterScopeState.mockResolvedValue({ required: ["channel:read:ads"], missing: [] });
    mocks.writeModuleDiagnostics.mockResolvedValue([]);
    mocks.getAdSchedule.mockResolvedValue({ fetched: true, reason: null, detail: {}, schedule: {
      nextAdAt, duration: 60, lastAdAt: null, prerollFreeTime: 120, snoozeCount: 0, snoozeRefreshAt: null,
    } satisfies AdSchedule });
    let resolveIdentity: ((identity: { userId: string }) => void) | undefined;
    mocks.getBotIdentity.mockImplementationOnce(() => new Promise((resolve) => {
      resolveIdentity = resolve;
    })).mockResolvedValue({ userId: "bot-1" });
    mocks.getAppAccessToken.mockResolvedValue("app-token");
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      data: [{ is_sent: true, message_id: "message-five-minute" }],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const object = objectFor("kanal-a");
    const enqueue = vi.fn().mockResolvedValue("enqueued");
    (object as unknown as { enqueueOverlayAlert: typeof enqueue }).enqueueOverlayAlert = enqueue;

    await object.scheduleAdPrewarning(dueAt);
    const pendingSend = object.alarm();
    await vi.waitFor(() => { expect(mocks.getBotIdentity).toHaveBeenCalledOnce(); });

    currentSettings = { ...currentSettings, overlayCardsEnabled: true, overlayCardMarks: [1] };
    settingsRevision = 2;
    await object.reconcileCachedAdPrewarning(["channel:read:ads"]);
    resolveIdentity?.({ userId: "bot-1" });
    await pendingSend;

    expect(storageOf(object).values.get("channel:alarm_schedule")).toMatchObject({
      ad_prewarning: { deadline: cardDueAt },
    });

    vi.setSystemTime(cardDueAt);
    await object.alarm();
    expect(enqueue).toHaveBeenCalledOnce();
    expect(enqueue).toHaveBeenCalledWith("ads-card:2026-09-24T12:05:00.000Z:1", {
      text: "Ad in 1 minutes.", durationSeconds: 5, volumePercent: 0,
    });
    expect(fetchMock).toHaveBeenCalledOnce();

    await object.alarm();
    expect(enqueue).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("keeps a settings-save replan when the old card fetch fails", async () => {
    vi.useFakeTimers();
    const dueAt = Date.parse("2026-09-24T12:00:00.000Z");
    const nextAdAt = new Date(dueAt + 5 * 60_000).toISOString();
    const oneMinuteDueAt = dueAt + 4 * 60_000;
    vi.setSystemTime(dueAt);
    let currentSettings = {
      automatic: "auto", manual: "manual", leadSeconds: 60,
      prewarningTextEnabled: false, prewarningText: "",
      overlayCardsEnabled: true, overlayCardMarks: [5], overlayCardText: "Ad in {ads.minutes} minutes.",
    };
    let settingsRevision = 1;
    mocks.getChannelModuleForChannel.mockImplementation(() => Promise.resolve({
      channelId: "kanal-a", moduleId: "ads", enabled: true, revision: settingsRevision,
      settings: JSON.stringify(currentSettings),
    }));
    mocks.moduleBroadcasterScopeState.mockResolvedValue({ required: ["channel:read:ads"], missing: [] });
    mocks.writeModuleDiagnostics.mockResolvedValue([]);
    let resolveFetch: ((result: AdScheduleResult) => void) | undefined;
    const schedule: AdSchedule = {
      nextAdAt, duration: 60, lastAdAt: null, prerollFreeTime: 120, snoozeCount: 0, snoozeRefreshAt: null,
    };
    mocks.getAdSchedule.mockImplementationOnce(() => new Promise<AdScheduleResult>((resolve) => { resolveFetch = resolve; }))
      .mockResolvedValue({ fetched: true, reason: null, detail: {}, schedule });
    const object = objectFor("kanal-a");
    const enqueue = vi.fn().mockResolvedValue("enqueued");
    (object as unknown as { enqueueOverlayAlert: typeof enqueue }).enqueueOverlayAlert = enqueue;

    await object.storeAdSchedule(schedule, new Date(dueAt).toISOString(), undefined, undefined, false);
    await object.scheduleAdPrewarning(dueAt);
    const pendingRun = object.alarm();
    await vi.waitFor(() => { expect(mocks.getAdSchedule).toHaveBeenCalledOnce(); });

    currentSettings = { ...currentSettings, overlayCardMarks: [1] };
    settingsRevision += 1;
    await object.reconcileCachedAdPrewarning(["channel:read:ads"]);
    resolveFetch?.({ fetched: false, reason: "http_503", detail: { status: 503 }, schedule: null });
    await pendingRun;

    expect(storageOf(object).values.get("channel:alarm_schedule")).toMatchObject({
      ad_prewarning: { deadline: oneMinuteDueAt },
    });

    vi.setSystemTime(oneMinuteDueAt);
    await object.alarm();

    expect(enqueue).toHaveBeenCalledOnce();
    expect(enqueue).toHaveBeenCalledWith(`ads-card:${nextAdAt}:1`, {
      text: "Ad in 1 minutes.", durationSeconds: 5, volumePercent: 0,
    });
    expect(storageOf(object).values.get("channel:alarm_schedule")).not.toHaveProperty("ad_prewarning");
  });

  it("keeps terminally failed chat warnings done across later marks and a Durable Object restart", async () => {
    vi.useFakeTimers();
    const dueAt = Date.parse("2026-09-24T12:00:00.000Z");
    const nextAdAt = new Date(dueAt + 2 * 60_000).toISOString();
    const laterCardAt = dueAt + 60_000;
    vi.setSystemTime(dueAt);
    mocks.getChannelModuleForChannel.mockResolvedValue({
      channelId: "kanal-a", moduleId: "ads", enabled: true, revision: 1,
      settings: JSON.stringify({ automatic: "auto", manual: "manual", leadSeconds: 120,
        prewarningTextEnabled: true, prewarningText: "Ad in {ads.seconds} seconds.",
        overlayCardsEnabled: true, overlayCardMarks: [1], overlayCardText: "Ad in {ads.minutes} minutes." }),
    });
    mocks.moduleBroadcasterScopeState.mockResolvedValue({ required: ["channel:read:ads"], missing: [] });
    mocks.getAdSchedule.mockResolvedValueOnce({ fetched: false, reason: "http_403", detail: { status: 403 }, schedule: null })
      .mockResolvedValue({ fetched: true, reason: null, detail: {}, schedule: {
        nextAdAt, duration: 60, lastAdAt: null, prerollFreeTime: 120, snoozeCount: 0, snoozeRefreshAt: null,
      } });
    mocks.writeModuleDiagnostics.mockResolvedValue([]);
    const schedule: AdSchedule = {
      nextAdAt, duration: 60, lastAdAt: null, prerollFreeTime: 120, snoozeCount: 0, snoozeRefreshAt: null,
    };
    const object = objectFor("kanal-a");

    await object.storeAdSchedule(schedule, new Date(dueAt).toISOString(), undefined, undefined, false);
    await object.scheduleAdPrewarning(dueAt);
    await object.alarm();

    expect(mocks.writeModuleDiagnostics).toHaveBeenCalledOnce();
    expect(mocks.writeModuleDiagnostics.mock.calls[0]?.[5]).toMatchObject([
      { code: "ads.prewarning.schedule_error", detail: { reason: "http_403", status: 403 } },
    ]);
    expect(storageOf(object).values.get("channel:alarm_schedule")).toMatchObject({
      ad_prewarning: { deadline: laterCardAt },
    });
    expect(storageOf(object).values.get("channel:alarm_schedule")).not.toMatchObject({
      ad_prewarning: { deadline: dueAt },
    });

    const persistedValues = storageOf(object).values;
    expect(persistedValues.get("ads:prewarning_done_tasks")).toEqual({
      breakIdentity: nextAdAt,
      taskIdentities: [`chat:${nextAdAt}`],
    });

    // A new instance reads the same Durable Object storage. Its reconciliation
    // must retain the card deadline without resurrecting the completed chat.
    const restartedObject = objectFor("kanal-a", { values: persistedValues });
    await restartedObject.reconcileCachedAdPrewarning(["channel:read:ads"]);
    expect(storageOf(restartedObject).values.get("channel:alarm_schedule")).toMatchObject({
      ad_prewarning: { deadline: laterCardAt },
    });

    vi.setSystemTime(laterCardAt);
    const enqueue = vi.fn().mockResolvedValue("enqueued");
    (restartedObject as unknown as { enqueueOverlayAlert: typeof enqueue }).enqueueOverlayAlert = enqueue;
    await restartedObject.alarm();

    expect(enqueue).toHaveBeenCalledOnce();
    expect(mocks.getAdSchedule).toHaveBeenCalledTimes(2);
    expect(mocks.writeModuleDiagnostics).toHaveBeenCalledOnce();
    expect(storageOf(restartedObject).values.get("channel:alarm_schedule")).not.toHaveProperty("ad_prewarning");
    expect(storageOf(restartedObject).values.get("ads:prewarning_done_tasks")).toEqual({
      breakIdentity: nextAdAt,
      taskIdentities: [`chat:${nextAdAt}`, `card:1:${nextAdAt}`],
    });

    // If the terminal chat had been re-armed behind the card, this immediate
    // follow-up alarm would fetch and send it late.
    await restartedObject.alarm();
    expect(mocks.getAdSchedule).toHaveBeenCalledTimes(2);
    expect(mocks.writeModuleDiagnostics).toHaveBeenCalledOnce();
  });

  it("keeps a terminal completion when its diagnostic write fails", async () => {
    vi.useFakeTimers();
    const dueAt = Date.parse("2026-09-24T12:00:00.000Z");
    const nextAdAt = new Date(dueAt + 60_000).toISOString();
    vi.setSystemTime(dueAt);
    mocks.getChannelModuleForChannel.mockResolvedValue({
      channelId: "kanal-a", moduleId: "ads", enabled: true, revision: 1,
      settings: JSON.stringify({ automatic: "auto", manual: "manual", leadSeconds: 60,
        prewarningTextEnabled: true, prewarningText: "Ad in {ads.seconds} seconds." }),
    });
    mocks.moduleBroadcasterScopeState.mockResolvedValue({ required: ["channel:read:ads"], missing: [] });
    mocks.getAdSchedule.mockResolvedValueOnce({ fetched: false, reason: "http_403", detail: { status: 403 }, schedule: null })
      .mockResolvedValue({ fetched: true, reason: null, detail: {}, schedule: {
        nextAdAt, duration: 60, lastAdAt: null, prerollFreeTime: 120, snoozeCount: 0, snoozeRefreshAt: null,
      } satisfies AdSchedule });
    mocks.writeModuleDiagnostics.mockRejectedValueOnce(new Error("diagnostics unavailable"));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const object = objectFor("kanal-a");
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await object.storeAdSchedule({
        nextAdAt, duration: 60, lastAdAt: null, prerollFreeTime: 120, snoozeCount: 0, snoozeRefreshAt: null,
      }, new Date(dueAt).toISOString(), undefined, undefined, false);
      await object.scheduleAdPrewarning(dueAt);
      await object.alarm();

      expect(storageOf(object).values.get("ads:prewarning_done_tasks")).toEqual({
        breakIdentity: nextAdAt,
        taskIdentities: [`chat:${nextAdAt}`],
      });
      expect(mocks.writeModuleDiagnostics).toHaveBeenCalledOnce();

      vi.setSystemTime(dueAt + 5_000);
      await object.alarm();

      expect(mocks.getAdSchedule).toHaveBeenCalledOnce();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(mocks.writeModuleDiagnostics).toHaveBeenCalledOnce();
    } finally {
      errorLog.mockRestore();
    }
  });

  it("does not resend a card after the chat retry throws", async () => {
    vi.useFakeTimers();
    const chatDueAt = Date.parse("2026-09-24T12:00:00.000Z");
    const cardDueAt = chatDueAt + 60_000;
    const nextAdAt = new Date(chatDueAt + 2 * 60_000).toISOString();
    vi.setSystemTime(cardDueAt);
    mocks.getChannelModuleForChannel.mockResolvedValue({
      channelId: "kanal-a", moduleId: "ads", enabled: true, revision: 1,
      settings: JSON.stringify({ automatic: "auto", manual: "manual", leadSeconds: 120,
        prewarningTextEnabled: true, prewarningText: "Ad in {ads.seconds} seconds.",
        overlayCardsEnabled: true, overlayCardMarks: [1], overlayCardText: "Ad in {ads.minutes} minutes." }),
    });
    mocks.moduleBroadcasterScopeState.mockResolvedValue({ required: ["channel:read:ads"], missing: [] });
    const schedule: AdSchedule = {
      nextAdAt, duration: 60, lastAdAt: null, prerollFreeTime: 120, snoozeCount: 0, snoozeRefreshAt: null,
    };
    mocks.getAdSchedule.mockResolvedValue({ fetched: true, reason: null, detail: {}, schedule });
    mocks.writeModuleDiagnostics.mockResolvedValue([]);
    mocks.getBotIdentity.mockRejectedValueOnce(new Error("identity lookup unavailable"))
      .mockResolvedValue({ userId: "bot-1" });
    mocks.getAppAccessToken.mockResolvedValue("app-token");
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      data: [{ is_sent: true, message_id: "message-1" }],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const object = objectFor("kanal-a");
    const enqueue = vi.fn().mockResolvedValue("enqueued");
    (object as unknown as { enqueueOverlayAlert: typeof enqueue }).enqueueOverlayAlert = enqueue;
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await object.storeAdSchedule(schedule, new Date(chatDueAt).toISOString(), undefined, undefined, false);
      await object.scheduleAdPrewarning(chatDueAt);
      await object.alarm();

      expect(enqueue).toHaveBeenCalledOnce();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(storageOf(object).values.get("ads:prewarning_done_tasks")).toEqual({
        breakIdentity: nextAdAt,
        taskIdentities: [`card:1:${nextAdAt}`],
      });

      vi.setSystemTime(cardDueAt + 5_000);
      await object.alarm();

      expect(enqueue).toHaveBeenCalledOnce();
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(storageOf(object).values.get("ads:prewarning_done_tasks")).toEqual({
        breakIdentity: nextAdAt,
        taskIdentities: [`card:1:${nextAdAt}`, `chat:${nextAdAt}`],
      });
    } finally {
      errorLog.mockRestore();
    }
  });

  it("delivers every task due when a clamped Retry-After wakes the dispatcher", async () => {
    vi.useFakeTimers();
    const chatDueAt = Date.parse("2026-09-24T12:00:00.000Z");
    const cardDueAt = chatDueAt + 60_000;
    const nextAdAt = new Date(chatDueAt + 2 * 60_000).toISOString();
    vi.setSystemTime(chatDueAt);
    mocks.getChannelModuleForChannel.mockResolvedValue({
      channelId: "kanal-a", moduleId: "ads", enabled: true, revision: 1,
      settings: JSON.stringify({ automatic: "auto", manual: "manual", leadSeconds: 120,
        prewarningTextEnabled: true, prewarningText: "Ad in {ads.seconds} seconds.",
        overlayCardsEnabled: true, overlayCardMarks: [1], overlayCardText: "Ad in {ads.minutes} minutes." }),
    });
    mocks.moduleBroadcasterScopeState.mockResolvedValue({ required: ["channel:read:ads"], missing: [] });
    mocks.writeModuleDiagnostics.mockResolvedValue([]);
    const schedule: AdSchedule = {
      nextAdAt, duration: 60, lastAdAt: null, prerollFreeTime: 120, snoozeCount: 0, snoozeRefreshAt: null,
    };
    mocks.getAdSchedule.mockResolvedValueOnce({
      fetched: false,
      reason: "http_503",
      detail: { status: 503, retryAfter: chatDueAt + 10 * 60_000 },
      schedule: null,
    }).mockResolvedValue({ fetched: true, reason: null, detail: {}, schedule });
    mocks.getBotIdentity.mockResolvedValue({ userId: "bot-1" });
    mocks.getAppAccessToken.mockResolvedValue("app-token");
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      data: [{ is_sent: true, message_id: "message-1" }],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const object = objectFor("kanal-a");
    const enqueue = vi.fn().mockResolvedValue("enqueued");
    (object as unknown as { enqueueOverlayAlert: typeof enqueue }).enqueueOverlayAlert = enqueue;

    await object.storeAdSchedule(schedule, new Date(chatDueAt).toISOString(), undefined, undefined, false);
    await object.scheduleAdPrewarning(chatDueAt);
    await object.alarm();

    expect(storageOf(object).values.get("channel:alarm_schedule")).toMatchObject({
      ad_prewarning: { deadline: chatDueAt, nextAttemptAt: cardDueAt, failures: 1 },
    });
    expect(enqueue).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();

    vi.setSystemTime(cardDueAt);
    await object.alarm();

    expect(enqueue).toHaveBeenCalledOnce();
    expect(enqueue).toHaveBeenCalledWith(`ads-card:${nextAdAt}:1`, expect.any(Object));
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(storageOf(object).values.get("ads:prewarning_done_tasks")).toEqual({
      breakIdentity: nextAdAt,
      taskIdentities: [`card:1:${nextAdAt}`, `chat:${nextAdAt}`],
    });
  });

  it.each([
    ["oversized Retry-After seconds", Date.parse("2026-09-24T12:00:00.000Z") + 2_147_483_647_000, true, 60_000],
    ["far-future HTTP-date", Date.parse("2100-01-01T00:00:00.000Z"), false, 5 * 60_000],
    ["negative Retry-After", Date.parse("2026-09-24T11:59:59.000Z"), true, 5_000],
    ["invalid Retry-After", null, true, 5_000],
  ] as const)("bounds %s to the next mark and five-minute horizon", async (_label, retryAfter, includeNextMark, delay) => {
    vi.useFakeTimers();
    const dueAt = Date.parse("2026-09-24T12:00:00.000Z");
    const nextAdAt = new Date(dueAt + 120_000).toISOString();
    vi.setSystemTime(dueAt);
    mocks.getChannelModuleForChannel.mockResolvedValue({
      channelId: "kanal-a", moduleId: "ads", enabled: true, revision: 1,
      settings: JSON.stringify({ automatic: "auto", manual: "manual", leadSeconds: 120,
        prewarningTextEnabled: true, prewarningText: "Ad in {ads.seconds} seconds.",
        overlayCardsEnabled: includeNextMark, overlayCardMarks: [1], overlayCardText: "Ad in {ads.minutes} minutes." }),
    });
    mocks.moduleBroadcasterScopeState.mockResolvedValue({ required: ["channel:read:ads"], missing: [] });
    mocks.writeModuleDiagnostics.mockResolvedValue([]);
    const schedule: AdSchedule = {
      nextAdAt, duration: 60, lastAdAt: null, prerollFreeTime: 120, snoozeCount: 0, snoozeRefreshAt: null,
    };
    mocks.getAdSchedule.mockResolvedValue({
      fetched: false,
      reason: "http_503",
      detail: { status: 503, retryAfter },
      schedule: null,
    });
    const object = objectFor("kanal-a");
    await object.storeAdSchedule(schedule, new Date(dueAt).toISOString(), undefined, undefined, false);
    await object.scheduleAdPrewarning(dueAt);

    await object.alarm();

    expect(storageOf(object).values.get("channel:alarm_schedule")).toMatchObject({
      ad_prewarning: { deadline: dueAt, nextAttemptAt: dueAt + delay, failures: 1 },
    });
  });

  it("retries when the final current-settings reconcile fails and then runs the remaining card", async () => {
    vi.useFakeTimers();
    const dueAt = Date.parse("2026-09-24T12:00:00.000Z");
    const nextAdAt = new Date(dueAt + 5 * 60_000).toISOString();
    const oneMinuteDueAt = dueAt + 4 * 60_000;
    vi.setSystemTime(dueAt);
    let failSettingsQuery = false;
    mocks.getChannelModuleForChannel.mockResolvedValue({
      channelId: "kanal-a", moduleId: "ads", enabled: true, revision: 1,
      settings: JSON.stringify({ automatic: "auto", manual: "manual", prewarningTextEnabled: false,
        overlayCardsEnabled: true, overlayCardMarks: [5, 1], overlayCardText: "Ad in {ads.minutes} minutes." }),
    });
    mocks.moduleBroadcasterScopeState.mockResolvedValue({ required: ["channel:read:ads"], missing: [] });
    mocks.writeModuleDiagnostics.mockResolvedValue([]);
    const schedule: AdSchedule = {
      nextAdAt, duration: 60, lastAdAt: null, prerollFreeTime: 120, snoozeCount: 0, snoozeRefreshAt: null,
    };
    mocks.getAdSchedule.mockImplementationOnce(() => {
      failSettingsQuery = true;
      return Promise.resolve({ fetched: true, reason: null, detail: {}, schedule });
    }).mockResolvedValue({ fetched: true, reason: null, detail: {}, schedule });
    const object = objectFor("kanal-a", { failAdsSettingsQuery: () => failSettingsQuery });
    const accepted = new Set<string>();
    const enqueue = vi.fn((operationId: string) => {
      if (accepted.has(operationId)) return Promise.resolve("duplicate" as const);
      accepted.add(operationId);
      return Promise.resolve("enqueued" as const);
    });
    (object as unknown as { enqueueOverlayAlert: typeof enqueue }).enqueueOverlayAlert = enqueue;
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await object.storeAdSchedule(schedule, new Date(dueAt).toISOString(), undefined, undefined, false);
      await object.scheduleAdPrewarning(dueAt);
      await object.alarm();

      expect(accepted).toEqual(new Set([`ads-card:${nextAdAt}:5`]));
      expect(storageOf(object).values.get("channel:alarm_schedule")).toMatchObject({
        ad_prewarning: { deadline: dueAt, nextAttemptAt: dueAt + 5_000, failures: 1 },
      });
      expect(errorLog).toHaveBeenCalled();

      failSettingsQuery = false;
      vi.setSystemTime(dueAt + 5_000);
      await object.alarm();

      expect(accepted).toEqual(new Set([`ads-card:${nextAdAt}:5`]));
      expect(storageOf(object).values.get("channel:alarm_schedule")).toMatchObject({
        ad_prewarning: { deadline: oneMinuteDueAt },
      });

      vi.setSystemTime(oneMinuteDueAt);
      await object.alarm();

      expect(accepted).toEqual(new Set([`ads-card:${nextAdAt}:5`, `ads-card:${nextAdAt}:1`]));
      expect(enqueue.mock.calls.map(([operationId]) => operationId)).toEqual([
        `ads-card:${nextAdAt}:5`, `ads-card:${nextAdAt}:1`,
      ]);
      expect(storageOf(object).values.get("channel:alarm_schedule")).not.toHaveProperty("ad_prewarning");
    } finally {
      errorLog.mockRestore();
    }
  });

  it("uses dispatcher backoff and Retry-After for repeated schedule-fetch failures", async () => {
    vi.useFakeTimers();
    const dueAt = Date.parse("2026-09-24T12:00:00.000Z");
    const nextAdAt = new Date(dueAt + 120_000).toISOString();
    vi.setSystemTime(dueAt);
    mocks.getChannelModuleForChannel.mockResolvedValue({
      channelId: "kanal-a", moduleId: "ads", enabled: true, revision: 1,
      settings: JSON.stringify({ automatic: "auto", manual: "manual", leadSeconds: 120,
        prewarningTextEnabled: true, prewarningText: "Ad in {ads.seconds} seconds.", overlayCardsEnabled: false }),
    });
    mocks.moduleBroadcasterScopeState.mockResolvedValue({ required: ["channel:read:ads"], missing: [] });
    mocks.writeModuleDiagnostics.mockResolvedValue([]);
    const schedule: AdSchedule = {
      nextAdAt, duration: 60, lastAdAt: null, prerollFreeTime: 120, snoozeCount: 0, snoozeRefreshAt: null,
    };
    mocks.getAdSchedule
      .mockResolvedValueOnce({ fetched: false, reason: "rate_limited", detail: { retryAfter: dueAt + 30_000 }, schedule: null })
      .mockResolvedValueOnce({ fetched: false, reason: "http_503", detail: { status: 503, retryAfter: dueAt + 60_000 }, schedule: null })
      .mockResolvedValue({ fetched: true, reason: null, detail: {}, schedule });
    mocks.getBotIdentity.mockResolvedValue({ userId: "bot-1" });
    mocks.getAppAccessToken.mockResolvedValue("app-token");
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      data: [{ is_sent: true, message_id: "message-retried" }],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const object = objectFor("kanal-a");
    await object.storeAdSchedule(schedule, new Date(dueAt).toISOString(), undefined, undefined, false);
    await object.scheduleAdPrewarning(dueAt);

    await object.alarm();
    expect(storageOf(object).values.get("channel:alarm_schedule")).toMatchObject({
      ad_prewarning: { deadline: dueAt, nextAttemptAt: dueAt + 30_000, failures: 1 },
    });
    expect(fetchMock).not.toHaveBeenCalled();

    vi.setSystemTime(dueAt + 5_000);
    await object.alarm();
    expect(mocks.getAdSchedule).toHaveBeenCalledOnce();

    vi.setSystemTime(dueAt + 30_000);
    await object.alarm();
    expect(storageOf(object).values.get("channel:alarm_schedule")).toMatchObject({
      ad_prewarning: { deadline: dueAt, nextAttemptAt: dueAt + 60_000, failures: 2 },
    });
    expect(fetchMock).not.toHaveBeenCalled();

    vi.setSystemTime(dueAt + 40_000);
    await object.alarm();
    expect(mocks.getAdSchedule).toHaveBeenCalledTimes(2);
    expect(fetchMock).not.toHaveBeenCalled();

    vi.setSystemTime(dueAt + 60_000);
    await object.alarm();

    expect(mocks.getAdSchedule).toHaveBeenCalledTimes(3);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(storageOf(object).values.get("channel:alarm_schedule")).not.toHaveProperty("ad_prewarning");
  });

  it("keeps the snoozed break alarm when a stale last-mark send finishes", async () => {
    vi.useFakeTimers();
    const dueAt = Date.parse("2026-09-24T12:00:00.000Z");
    vi.setSystemTime(dueAt);
    const firstSchedule: AdSchedule = {
      nextAdAt: "2026-09-24T12:01:00.000Z", duration: 60, lastAdAt: null,
      prerollFreeTime: 120, snoozeCount: 0, snoozeRefreshAt: null,
    };
    const snoozedSchedule: AdSchedule = {
      ...firstSchedule, nextAdAt: "2026-09-24T12:08:00.000Z", snoozeCount: 1,
    };
    const replacementFirstMark = Date.parse(snoozedSchedule.nextAdAt ?? "") - 5 * 60_000;
    mocks.getChannelModuleForChannel.mockResolvedValue({
      channelId: "kanal-a", moduleId: "ads", enabled: true, revision: 1,
      settings: JSON.stringify({ automatic: "auto", manual: "manual", leadSeconds: 60,
        prewarningTextEnabled: true, prewarningText: "Ad in {ads.seconds} seconds.",
        overlayCardsEnabled: true, overlayCardMarks: [5, 1], overlayCardText: "Ad in {ads.minutes} minutes." }),
    });
    mocks.moduleBroadcasterScopeState.mockResolvedValue({ required: ["channel:read:ads"], missing: [] });
    mocks.writeModuleDiagnostics.mockResolvedValue([]);
    mocks.getAdSchedule.mockResolvedValue({ fetched: true, reason: null, detail: {}, schedule: firstSchedule });
    let resolveIdentity: ((identity: { userId: string }) => void) | undefined;
    mocks.getBotIdentity.mockImplementationOnce(() => new Promise((resolve) => {
      resolveIdentity = resolve;
    }));
    mocks.getAppAccessToken.mockResolvedValue("app-token");
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      data: [{ is_sent: true, message_id: "message-stale" }],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const object = objectFor("kanal-a");
    const enqueue = vi.fn().mockResolvedValue("enqueued");
    (object as unknown as { enqueueOverlayAlert: typeof enqueue }).enqueueOverlayAlert = enqueue;
    await object.scheduleAdPrewarning(dueAt);
    const staleAlarmRun = object.alarm();
    await vi.waitFor(() => { expect(mocks.getBotIdentity).toHaveBeenCalledOnce(); });

    await object.storeAdSchedule(snoozedSchedule, new Date(dueAt + 1).toISOString(), undefined, undefined, false);
    await object.scheduleAdPrewarning(replacementFirstMark);
    resolveIdentity?.({ userId: "bot-1" });
    await staleAlarmRun;

    expect(fetchMock).not.toHaveBeenCalled();
    expect(storageOf(object).values.get("channel:alarm_schedule")).toMatchObject({
      ad_prewarning: { deadline: replacementFirstMark },
    });

    vi.setSystemTime(replacementFirstMark);
    mocks.getAdSchedule.mockResolvedValue({ fetched: true, reason: null, detail: {}, schedule: snoozedSchedule });
    await object.alarm();

    expect(enqueue).toHaveBeenCalledWith("ads-card:2026-09-24T12:08:00.000Z:5", {
      text: "Ad in 5 minutes.", durationSeconds: 5, volumePercent: 0,
    });
  });

  it("drops old card marks when a snooze replaces the scheduled ad", async () => {
    vi.useFakeTimers();
    const dueAt = Date.parse("2026-09-24T12:00:00.000Z");
    const firstNextAdAt = new Date(dueAt + 5 * 60_000).toISOString();
    vi.setSystemTime(dueAt);
    mocks.getChannelModuleForChannel.mockResolvedValue({
      channelId: "kanal-a", moduleId: "ads", enabled: true, revision: 1,
      settings: JSON.stringify({ automatic: "auto", manual: "manual", prewarningTextEnabled: false,
        prewarningText: "", overlayCardsEnabled: true, overlayCardMarks: [5, 1],
        overlayCardText: "Ad break in {ads.minutes} minutes." }),
    });
    mocks.moduleBroadcasterScopeState.mockResolvedValue({ required: ["channel:read:ads"], missing: [] });
    mocks.writeModuleDiagnostics.mockResolvedValue([]);
    const firstSchedule = {
      nextAdAt: firstNextAdAt, duration: 60, lastAdAt: null, prerollFreeTime: 120, snoozeCount: 1, snoozeRefreshAt: null,
    } satisfies AdSchedule;
    const snoozedSchedule = {
      ...firstSchedule, nextAdAt: "2026-09-24T12:20:00.000Z", snoozeCount: 0,
    } satisfies AdSchedule;
    mocks.getAdSchedule.mockResolvedValue({ fetched: true, reason: null, detail: {}, schedule: firstSchedule });
    const object = objectFor("kanal-a");
    const enqueue = vi.fn().mockResolvedValue("enqueued");
    (object as unknown as { enqueueOverlayAlert: typeof enqueue }).enqueueOverlayAlert = enqueue;

    await object.scheduleAdPrewarning(dueAt);
    await object.alarm();
    expect(storageOf(object).values.get("ads:prewarning_done_tasks")).toEqual({
      breakIdentity: firstNextAdAt,
      taskIdentities: [`card:5:${firstNextAdAt}`],
    });
    await object.storeAdSchedule(snoozedSchedule, "2026-09-24T12:00:01.000Z");
    expect(storageOf(object).values.has("ads:prewarning_done_tasks")).toBe(false);
    mocks.getAdSchedule.mockResolvedValue({ fetched: true, reason: null, detail: {}, schedule: snoozedSchedule });
    const replacementDueAt = Date.parse(snoozedSchedule.nextAdAt) - 5 * 60_000;
    vi.setSystemTime(replacementDueAt);

    await object.alarm();

    expect(enqueue.mock.calls.map((call: unknown[]) => String(call[0]))).toEqual([
      "ads-card:2026-09-24T12:05:00.000Z:5",
      "ads-card:2026-09-24T12:20:00.000Z:5",
    ]);
    expect(storageOf(object).values.get("channel:alarm_schedule")).toMatchObject({
      ad_prewarning: { deadline: replacementDueAt + 4 * 60_000 },
    });
    expect(storageOf(object).values.get("ads:prewarning_done_tasks")).toEqual({
      breakIdentity: snoozedSchedule.nextAdAt,
      taskIdentities: [`card:5:${snoozedSchedule.nextAdAt}`],
    });
  });

  it("schedules a break-over card from the complete channel.ad_break.begin payload", async () => {
    vi.useFakeTimers();
    const startedAt = "2026-09-24T12:00:00.000Z";
    const nowAtMs = Date.parse(startedAt);
    const dueAtMs = nowAtMs + 90_000;
    vi.setSystemTime(nowAtMs);
    mocks.getChannelModuleForChannel.mockResolvedValue({
      channelId: "kanal-a", moduleId: "ads", enabled: true, revision: 1,
      settings: JSON.stringify({ automatic: "auto", manual: "manual", prewarningTextEnabled: false, prewarningText: "",
        overlayCardsEnabled: false,
        breakOverCardEnabled: true, breakOverCardText: "Ad break over after {ads.duration} seconds." }),
    });
    mocks.moduleBroadcasterScopeState.mockResolvedValue({ required: ["channel:read:ads"], missing: ["channel:read:ads"] });
    const object = objectFor("kanal-a");
    const enqueue = vi.fn().mockResolvedValue("enqueued");
    (object as unknown as { enqueueOverlayAlert: typeof enqueue }).enqueueOverlayAlert = enqueue;
    const environment = {
      DB: { prepare: () => ({ bind: () => ({ first: () => Promise.resolve(null) }) }) } as unknown as D1Database,
      TWITCH_CLIENT_ID: "client", TWITCH_CLIENT_SECRET: "secret",
      CHANNEL: { idFromName: () => "kanal-a", get: () => object } as unknown as Env["CHANNEL"],
    };
    const payload = {
      broadcaster_user_id: "kanal-a", broadcaster_user_login: "demo_channel", broadcaster_user_name: "Demo Channel",
      requester_user_id: "viewer-1", requester_user_login: "viewer_demo", requester_user_name: "Viewer Demo",
      duration_seconds: 90, started_at: startedAt, is_automatic: false,
    };

    await scheduleAdBreakOverCard(environment, "kanal-a", payload, nowAtMs);
    vi.setSystemTime(dueAtMs);
    await object.alarm();

    expect(enqueue).toHaveBeenCalledWith(`ads-break-over:${startedAt}`, {
      text: "Ad break over after 90 seconds.", durationSeconds: 5, volumePercent: 0,
    });
  });

  it("discards a break-over card when the stream went offline during the break", async () => {
    vi.useFakeTimers();
    const startedAt = "2026-09-24T12:00:00.000Z";
    const endedAtMs = Date.parse(startedAt) + 90_000;
    vi.setSystemTime(Date.parse(startedAt) + 30_000);
    mocks.getChannelModuleForChannel.mockResolvedValue({
      channelId: "kanal-a", moduleId: "ads", enabled: true, revision: 1,
      settings: JSON.stringify({ automatic: "auto", manual: "manual", overlayCardsEnabled: false,
        breakOverCardEnabled: true, breakOverCardText: "Ad break over after {ads.duration} seconds." }),
    });
    const offlineDb = {
      prepare: (query: string) => ({
        bind: () => ({
          first: () => Promise.resolve(query.includes("FROM channel_stream_state") ? {
            state: "offline", source: "eventsub", changed_at: "2026-09-24T12:00:30.000Z",
            started_at: startedAt, stream_id: "stream-1", checked_at: null, transition_generation: 2,
          } : null),
          all: () => Promise.resolve({ results: [] }),
          run: () => Promise.resolve({ success: true }),
        }),
        first: () => Promise.resolve(null),
        run: () => Promise.resolve({ success: true }),
      }),
    } as unknown as D1Database;
    const object = objectFor("kanal-a");
    (object as unknown as { env: Env }).env = { DB: offlineDb } as Env;
    const enqueue = vi.fn().mockResolvedValue("enqueued");
    (object as unknown as { enqueueOverlayAlert: typeof enqueue }).enqueueOverlayAlert = enqueue;
    const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    await object.scheduleAdBreakOver(startedAt, endedAtMs, 90);
    vi.setSystemTime(endedAtMs);

    await object.alarm();

    expect(enqueue).not.toHaveBeenCalled();
    expect(debug).toHaveBeenCalledWith("Ad break-over card skipped while the channel is offline.", {
      channelId: "kanal-a", operationId: `ads-break-over:${startedAt}`,
    });
    debug.mockRestore();
  });

  it("skips a prewarning card when the stream is offline at its due mark", async () => {
    vi.useFakeTimers();
    const dueAt = Date.parse("2026-09-24T12:00:00.000Z");
    const schedule: AdSchedule = {
      nextAdAt: "2026-09-24T12:05:00.000Z", duration: 60, lastAdAt: null,
      prerollFreeTime: 120, snoozeCount: 0, snoozeRefreshAt: null,
    };
    vi.setSystemTime(dueAt);
    mocks.getChannelModuleForChannel.mockResolvedValue({
      channelId: "kanal-a", moduleId: "ads", enabled: true, revision: 1,
      settings: JSON.stringify({ automatic: "auto", manual: "manual", prewarningTextEnabled: false,
        overlayCardsEnabled: true, overlayCardMarks: [5, 1], overlayCardText: "Ad in {ads.minutes} minutes." }),
    });
    mocks.getAdSchedule.mockResolvedValue({ fetched: true, reason: null, detail: {}, schedule });
    mocks.writeModuleDiagnostics.mockResolvedValue([]);
    mocks.moduleBroadcasterScopeState.mockResolvedValue({ required: ["channel:read:ads"], missing: [] });
    const offlineDb = {
      prepare: (query: string) => ({
        bind: () => ({
          first: () => Promise.resolve(query.includes("FROM channel_stream_state") ? {
            state: "offline", source: "eventsub", changed_at: "2026-09-24T11:59:00.000Z",
            started_at: null, stream_id: null, checked_at: null, transition_generation: 2,
          } : null),
          all: () => Promise.resolve({ results: [] }),
          run: () => Promise.resolve({ success: true }),
        }),
        first: () => Promise.resolve(null),
        run: () => Promise.resolve({ success: true }),
      }),
    } as unknown as D1Database;
    const object = objectFor("kanal-a");
    (object as unknown as { env: Env }).env = { DB: offlineDb } as Env;
    const enqueue = vi.fn().mockResolvedValue("enqueued");
    (object as unknown as { enqueueOverlayAlert: typeof enqueue }).enqueueOverlayAlert = enqueue;
    const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    await object.scheduleAdPrewarning(dueAt);

    await object.alarm();

    expect(enqueue).not.toHaveBeenCalled();
    expect(debug).toHaveBeenCalledWith("Ad prewarning card skipped while the channel is offline.", {
      channelId: "kanal-a", operationId: "ads-card:2026-09-24T12:05:00.000Z:5",
    });
    debug.mockRestore();
  });

  it("clears the due warning when the schedule adapter reports a missing read scope", async () => {
    vi.useFakeTimers();
    const dueAt = Date.parse("2026-09-24T12:03:00.000Z");
    vi.setSystemTime(dueAt);
    mocks.getChannelModuleForChannel.mockResolvedValue({
      channelId: "kanal-a",
      moduleId: "ads",
      enabled: true,
      revision: 1,
      settings: JSON.stringify({
        automatic: "Automatic ad message",
        manual: "Manual ad message",
        prewarning: true,
        leadSeconds: 60,
        prewarningText: "Ad in {ads.seconds}",
      }),
    });
    mocks.moduleBroadcasterScopeState.mockResolvedValue({ required: ["channel:read:ads"], missing: [] });
    mocks.getAdSchedule.mockResolvedValue({ fetched: false, reason: "scope_missing", detail: { status: 403 }, schedule: null });
    mocks.writeModuleDiagnostics.mockResolvedValue([]);
    vi.stubGlobal("fetch", vi.fn());

    const object = objectFor("kanal-a");
    const storage = storageOf(object);
    await object.scheduleAdPrewarning(dueAt);

    await object.alarm();

    expect(mocks.getAdSchedule).toHaveBeenCalledOnce();
    expect(storage.values.get("channel:alarm_schedule") ?? {}).not.toHaveProperty("ad_prewarning");
    expect(mocks.writeModuleDiagnostics.mock.calls.at(-1)?.[5]).toMatchObject([
      { code: "ads.prewarning.scope_missing", detail: { scope: "channel:read:ads" } },
    ]);
  });

  it("clears an EventSub warning and records scope_missing when a refresh fetch loses consent", async () => {
    const now = "2026-09-24T12:00:00.000Z";
    const clearAdPrewarning = vi.fn().mockResolvedValue(undefined);
    const channelObject = {
      scheduleAdPrewarning: vi.fn().mockResolvedValue(undefined),
      clearAdPrewarning,
      storeAdSchedule: vi.fn().mockResolvedValue({}),
      getAdScheduleGeneration: vi.fn().mockResolvedValue(0),
      getCachedAdSchedule: vi.fn().mockResolvedValue(null),
    };
    const environment = {
      DB: { prepare: () => ({ bind: () => ({ first: () => Promise.resolve(null) }) }) } as unknown as D1Database,
      TWITCH_CLIENT_ID: "client",
      TWITCH_CLIENT_SECRET: "secret",
      CHANNEL: {
        idFromName: vi.fn(() => "kanal-a"),
        get: vi.fn(() => channelObject),
      } as unknown as Env["CHANNEL"],
    } as Env;
    mocks.getChannelModuleForChannel.mockResolvedValue({
      channelId: "kanal-a",
      moduleId: "ads",
      enabled: true,
      revision: 1,
      settings: JSON.stringify({
        automatic: "Automatic ad message",
        manual: "Manual ad message",
        prewarning: true,
        leadSeconds: 60,
        prewarningText: "Ad in {ads.seconds}",
      }),
    });
    mocks.moduleBroadcasterScopeState.mockResolvedValue({ required: ["channel:read:ads"], missing: [] });
    mocks.writeModuleDiagnostics.mockResolvedValue([]);

    await refreshAdPrewarning(
      environment,
      "kanal-a",
      "eventsub-online",
      now,
      vi.fn<typeof fetch>(),
      { fetched: false, reason: "scope_missing", detail: { status: 403 }, schedule: null },
    );

    expect(clearAdPrewarning).toHaveBeenCalledOnce();
    expect(mocks.writeModuleDiagnostics).toHaveBeenCalledWith(
      environment.DB,
      "kanal-a",
      "ads",
      "eventsub-online",
      null,
      [{ code: "ads.prewarning.scope_missing", detail: { scope: "channel:read:ads" } }],
      now,
    );
  });

  it("retries an app-token failure during the schedule fetch at a short delay and still sends before the ad", async () => {
    vi.useFakeTimers();
    const dueAt = Date.parse("2026-09-24T12:03:00.000Z");
    vi.setSystemTime(dueAt);
    const schedule: AdSchedule = {
      nextAdAt: "2026-09-24T12:04:00.000Z", // dueAt + 60s lead
      duration: 60,
      lastAdAt: null,
      prerollFreeTime: 120,
      snoozeCount: 0,
      snoozeRefreshAt: null,
    };
    mocks.getChannelModuleForChannel.mockResolvedValue({
      channelId: "kanal-a",
      moduleId: "ads",
      enabled: true,
      revision: 1,
      settings: JSON.stringify({
        automatic: "Automatic ad message",
        manual: "Manual ad message",
        prewarning: true,
        leadSeconds: 60,
        prewarningText: "Ad in {ads.seconds}",
      }),
    });
    mocks.moduleBroadcasterScopeState.mockResolvedValue({ required: ["channel:read:ads"], missing: [] });
    // T: the app token itself is unavailable, so the schedule fetch never
    // happens; T + 5s: the token is available again and the fetch succeeds.
    mocks.getAdSchedule
      .mockResolvedValueOnce({ fetched: false, reason: "app_token_unavailable", detail: { status: null }, schedule: null })
      .mockResolvedValue({ fetched: true, reason: null, detail: {}, schedule });
    mocks.writeModuleDiagnostics.mockResolvedValue([]);
    mocks.getBotIdentity.mockResolvedValue({ userId: "bot-1" });
    mocks.getAppAccessToken.mockResolvedValue("app-token");
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      data: [{ is_sent: true, message_id: "message-1" }],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const object = objectFor("kanal-a");
    const storage = storageOf(object);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await object.scheduleAdPrewarning(dueAt);

      // T: the schedule fetch fails on the app token, before any POST. The
      // occurrence is retried at a short delay instead of completing (and
      // giving up on the warning) or falling back to the generic 60s+ backoff.
      await object.alarm();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(mocks.getAdSchedule).toHaveBeenCalledTimes(1);
      expect(storage.values.get("channel:alarm_schedule")).toMatchObject({
        ad_prewarning: { deadline: dueAt, nextAttemptAt: dueAt + 5_000, failures: 1 },
      });
      expect(mocks.writeModuleDiagnostics.mock.calls.at(-1)?.[5]).toMatchObject([
        { code: "ads.prewarning.schedule_error", detail: { reason: "app_token_unavailable" } },
      ]);
      expect(errorLog).toHaveBeenCalled();

      // T + 5s: still well inside the 60s lead, so the retry fetches the
      // schedule again and sends the warning.
      vi.setSystemTime(dueAt + 5_000);
      await object.alarm();
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(storage.values.get("channel:alarm_schedule")).toMatchObject({
        "host:schedule_inputs_changed:event_times": { handler: "channel.module_schedule_inputs_changed" },
      });
      expect(storage.values.get("channel:alarm_schedule")).not.toHaveProperty("ad_prewarning");
      expect(mocks.writeModuleDiagnostics.mock.calls.at(-1)?.[5]).toMatchObject([
        { code: "ads.prewarning.announced" },
        { code: "host.chat.sent" },
      ]);
    } finally {
      errorLog.mockRestore();
    }
  });

  it("retries an app-token failure that never clears at +5s/+10s, then stops retrying once the ad has started", async () => {
    vi.useFakeTimers();
    const leadSeconds = 30; // settings schema minimum
    const dueAt = Date.parse("2026-09-24T12:03:00.000Z");
    const adStartsAtMs = dueAt + leadSeconds * 1_000;
    vi.setSystemTime(dueAt);
    mocks.getChannelModuleForChannel.mockResolvedValue({
      channelId: "kanal-a",
      moduleId: "ads",
      enabled: true,
      revision: 1,
      settings: JSON.stringify({
        automatic: "Automatic ad message",
        manual: "Manual ad message",
        prewarning: true,
        leadSeconds,
        prewarningText: "Ad in {ads.seconds}",
      }),
    });
    mocks.moduleBroadcasterScopeState.mockResolvedValue({ required: ["channel:read:ads"], missing: [] });
    // The app token never becomes available again -- every fetch fails the same way.
    mocks.getAdSchedule.mockResolvedValue({
      fetched: false,
      reason: "app_token_unavailable",
      detail: { status: null },
      schedule: null,
    });
    mocks.writeModuleDiagnostics.mockResolvedValue([]);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const object = objectFor("kanal-a");
    const storage = storageOf(object);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await object.scheduleAdPrewarning(dueAt);

      // T: well before the planned ad start, so the retryable failure throws
      // and gets the short retry instead of completing the occurrence.
      await object.alarm();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(storage.values.get("channel:alarm_schedule")).toMatchObject({
        ad_prewarning: { deadline: dueAt, nextAttemptAt: dueAt + 5_000, failures: 1 },
      });
      expect(errorLog).toHaveBeenCalled();

      // T + 5s: still before the ad start -- second retry, delay grows to 10s.
      vi.setSystemTime(dueAt + 5_000);
      await object.alarm();
      expect(storage.values.get("channel:alarm_schedule")).toMatchObject({
        ad_prewarning: { deadline: dueAt, nextAttemptAt: dueAt + 15_000, failures: 2 },
      });

      // Jump past the planned ad start (T + 30s): the next due alarm entry
      // (nextAttemptAt = T + 15s) is still picked up, but now
      // `Date.parse(now) < adStartsAtMs` is false, so processAdPrewarning
      // returns instead of throwing, and the occurrence completes with no
      // further retry entry.
      expect(dueAt + 40_000).toBeGreaterThan(adStartsAtMs);
      vi.setSystemTime(dueAt + 40_000);
      await object.alarm();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(storage.values.get("channel:alarm_schedule")).toBeUndefined();
      expect(mocks.writeModuleDiagnostics.mock.calls.at(-1)?.[5]).toMatchObject([
        { code: "ads.prewarning.schedule_error", detail: { reason: "app_token_unavailable" } },
      ]);
    } finally {
      errorLog.mockRestore();
    }
  });

  it("still sends when a timer/FAQ send just claimed the shared automated-output slot", async () => {
    vi.useFakeTimers();
    const timerSendAt = Date.parse("2026-09-24T12:03:00.000Z");
    const dueAt = timerSendAt + 1_000; // within the 5s shared automated-output window
    vi.setSystemTime(dueAt);
    const schedule: AdSchedule = {
      nextAdAt: "2026-09-24T12:04:00.000Z",
      duration: 60,
      lastAdAt: null,
      prerollFreeTime: 120,
      snoozeCount: 0,
      snoozeRefreshAt: null,
    };
    mocks.getChannelModuleForChannel.mockResolvedValue({
      channelId: "kanal-a",
      moduleId: "ads",
      enabled: true,
      revision: 1,
      settings: JSON.stringify({
        automatic: "Automatic ad message",
        manual: "Manual ad message",
        prewarning: true,
        leadSeconds: 60,
        prewarningText: "Ad in {ads.seconds}",
      }),
    });
    mocks.moduleBroadcasterScopeState.mockResolvedValue({ required: ["channel:read:ads"], missing: [] });
    mocks.getAdSchedule.mockResolvedValue({ fetched: true, reason: null, detail: {}, schedule });
    mocks.writeModuleDiagnostics.mockResolvedValue([]);
    mocks.getBotIdentity.mockResolvedValue({ userId: "bot-1" });
    mocks.getAppAccessToken.mockResolvedValue("app-token");
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      data: [{ is_sent: true, message_id: "message-1" }],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const object = objectFor("kanal-a");
    const storage = storageOf(object);
    // A timer (or FAQ) send claimed the shared automated-output slot 1s ago.
    storage.values.set(AUTOMATED_CHAT_OUTPUT_LAST_ATTEMPT_STORAGE_KEY, timerSendAt);

    await object.scheduleAdPrewarning(dueAt);
    await object.alarm();

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(mocks.writeModuleDiagnostics.mock.calls.at(-1)?.[5]).toMatchObject([
      { code: "ads.prewarning.announced" },
      { code: "host.chat.sent" },
    ]);
  });

  it("keeps a sent occurrence's send claim across clear+re-arm, but still sends a genuinely new occurrence", async () => {
    vi.useFakeTimers();
    const leadSeconds = 60;
    const dueAt = Date.parse("2026-09-24T12:03:00.000Z");
    const nextAdAt = dueAt + leadSeconds * 1_000;
    vi.setSystemTime(dueAt);
    mocks.getChannelModuleForChannel.mockResolvedValue({
      channelId: "kanal-a",
      moduleId: "ads",
      enabled: true,
      revision: 1,
      settings: JSON.stringify({
        automatic: "Automatic ad message",
        manual: "Manual ad message",
        prewarning: true,
        leadSeconds,
        prewarningText: "Ad in {ads.seconds}",
      }),
    });
    mocks.moduleBroadcasterScopeState.mockResolvedValue({ required: ["channel:read:ads"], missing: [] });
    mocks.writeModuleDiagnostics.mockResolvedValue([]);
    mocks.getBotIdentity.mockResolvedValue({ userId: "bot-1" });
    mocks.getAppAccessToken.mockResolvedValue("app-token");
    // A fresh Response per call: a mocked Response's body can only be read
    // once, and this test's second occurrence sends a second real POST.
    const fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify({
      data: [{ is_sent: true, message_id: "message-1" }],
    }), { status: 200 })));
    vi.stubGlobal("fetch", fetchMock);

    const object = objectFor("kanal-a");
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      mocks.getAdSchedule.mockResolvedValue({
        fetched: true,
        reason: null,
        detail: {},
        schedule: {
          nextAdAt: new Date(nextAdAt).toISOString(),
          duration: 60,
          lastAdAt: null,
          prerollFreeTime: 120,
          snoozeCount: 0,
          snoozeRefreshAt: null,
        } satisfies AdSchedule,
      });

      // The warning for this occurrence goes out normally.
      await object.scheduleAdPrewarning(dueAt);
      await object.alarm();
      expect(fetchMock).toHaveBeenCalledOnce();

      // Something unrelated (e.g. a schedule refresh) clears the alarm and
      // re-arms it for the exact same occurrence. Without the claim staying
      // in place, this would look like a brand new occurrence and send again.
      const diagnosticWrites = mocks.writeModuleDiagnostics.mock.calls.length;
      await object.clearAdPrewarning();
      await object.scheduleAdPrewarning(dueAt);
      await object.alarm();
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(mocks.writeModuleDiagnostics.mock.calls).toHaveLength(diagnosticWrites);

      // A genuinely later occurrence -- a different due-at ms with a matching
      // later ad -- must still be able to send.
      const laterDueAt = dueAt + 10 * 60_000;
      const laterNextAdAt = laterDueAt + leadSeconds * 1_000;
      mocks.getAdSchedule.mockResolvedValue({
        fetched: true,
        reason: null,
        detail: {},
        schedule: {
          nextAdAt: new Date(laterNextAdAt).toISOString(),
          duration: 60,
          lastAdAt: new Date(nextAdAt).toISOString(),
          prerollFreeTime: 120,
          snoozeCount: 0,
          snoozeRefreshAt: null,
        } satisfies AdSchedule,
      });
      vi.setSystemTime(laterDueAt);
      await object.scheduleAdPrewarning(laterDueAt);
      await object.alarm();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(mocks.writeModuleDiagnostics.mock.calls.at(-1)?.[5]).toMatchObject([
        { code: "ads.prewarning.announced" },
        { code: "host.chat.sent" },
      ]);
    } finally {
      errorLog.mockRestore();
    }
  });
});
