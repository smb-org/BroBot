import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { BotModule, ModuleEvent, ModuleExecutionContext, ModuleResult, StoredPointWelcome } from "../../src/modules/contract";
import { belaboxModule } from "../../src/modules/belabox";
import { tempVipsModule } from "../../src/modules/temp_vips";
import { DEFAULT_TEMP_VIPS_SETTINGS } from "../../src/modules/temp_vips/contracts";
import { BELABOX_DEFAULT_SETTINGS, BELABOX_STATS_URL_SECRET } from "../../src/modules/belabox/contracts";
import { channelEventsModule } from "../../src/modules/channel_events";
import { chatVotingModule } from "../../src/modules/chat_voting";
import { DEFAULT_CHAT_VOTING_SETTINGS } from "../../src/modules/chat_voting/contracts";
import { pointsModule } from "../../src/modules/points";
import { DEFAULT_POINTS_SETTINGS } from "../../src/modules/points/contracts";
import { pointsCatalog } from "../../src/modules/points/locale";
import { DEFAULT_EMOTE_SLOT_SETTINGS } from "../../src/modules/emote_slots/contracts";
import { parseSlotStake } from "../../src/modules/emote_slots/domain/chat";
import { commandFromMessage } from "../../src/modules/text_commands/domain";
import { textCommandModule } from "../../src/modules/text_commands";
import { createTextCommandRepository } from "../../src/modules/text_commands/adapters/d1";
import { statisticsModule } from "../../src/modules/statistics";
import { dispatchEventSubNotification, needsActiveChatterTracking, selectModulesForEvent } from "../../src/worker/dispatch";
import {
  upsertBotIdentity,
} from "../../src/worker/db/bot-identity";
import { encryptJson, parseKeyRing } from "../../src/worker/auth/crypto";
import { insertAppAccessToken, insertChannel, insertLoginIdentityAndSession, insertMember } from "./fixtures";
import { TestD1Database } from "./test-d1";
import { readChannelControls, readDispatchChannelState, setChannelControl } from "../../src/worker/db/channel-controls";
import { writeEventSubStreamState } from "../../src/worker/db/stream-state";

const CHAT_TYPE = "channel.chat.message";
const NOW = "2026-09-19T12:00:00.000Z";
const keyRing = JSON.stringify({
  active: { id: "aktiv", key: Buffer.from(new Uint8Array(32).fill(5)).toString("base64url") },
  retired: [],
});

/**
 * A module double. `MODULES` is empty, and the tests must not assume a real
 * module ever exists.
 */
const fakeModule = (
  id: string,
  handleEvent: (event: ModuleEvent) => ModuleResult | Promise<ModuleResult>,
  eventSubTypes: readonly string[] = [CHAT_TYPE],
): BotModule => ({
  id,
  navigationCategory: "chat",
  settingsSchema: z.object({ prefix: z.string() }),
  defaultSettings: { prefix: "!" },
  eventSubTypes,
  handleEvent,
});

const silentModule = (id: string) => fakeModule(id, () => ({ actions: [], diagnostics: [] }));

const activation = (moduleId: string, enabled = true, settings = '{"prefix":"!"}') =>
  ({ moduleId, enabled, settings });

const environment = (database: TestD1Database, publish = vi.fn()) => {
  const pointAccounts = new Set<string>();
  const startBonuses = new Map<string, number>();
  const pointBalances = new Map<string, number>();
  const pendingPointWelcomes = new Map<string, StoredPointWelcome>();
  const claimedPointWelcomes = new Map<string, string>();
  const deliveredPointWelcomes = new Set<string>();
  const channelObject = {
    publish,
    notifyScheduleInputsChanged: vi.fn().mockResolvedValue(undefined),
    reconcileTimerSchedules: vi.fn().mockResolvedValue(undefined),
    recordChatActivity: vi.fn().mockResolvedValue(0),
    recordRecentChatter: vi.fn().mockResolvedValue(undefined),
    clearActiveChatters: vi.fn().mockResolvedValue(undefined),
    getActiveChatterCount: vi.fn().mockResolvedValue(0),
    getActiveChatter: vi.fn().mockResolvedValue(null),
    claimAutomatedChatOutput: vi.fn().mockResolvedValue(true),
    recordBotChatMessage: vi.fn().mockResolvedValue(undefined),
    isRecentBotChatMessage: vi.fn().mockResolvedValue(false),
    getChatActivityCount: vi.fn().mockResolvedValue(0),
    getTwitchRateLimitRetryAfter: vi.fn().mockResolvedValue(null),
    setTwitchRateLimitRetryAfter: vi.fn().mockResolvedValue(undefined),
    transitionTimerStream: vi.fn().mockResolvedValue(undefined),
    touchPointAccount: vi.fn((_moduleId: string, _accountId: string, _login: string, startBonus: number) =>
      Promise.resolve({ welcomePending: true, startBonus })),
    preparePointChat: vi.fn((
      _moduleId: string,
      accountId: string,
      _login: string,
      startBonus: number,
      messageAt: number,
      live: boolean,
      _activityRules: { amount: number; windowMinutes: number; dailyCap: number },
      safetyNetRules: { amount: number; threshold: number } | null,
      welcomes: { messageId: string; language: "de" | "en"; currencyName: string; safetyNetText: string },
    ) => {
      const accountExisted = pointAccounts.has(accountId);
      if (!accountExisted) {
        pointAccounts.add(accountId);
        startBonuses.set(accountId, startBonus);
        pointBalances.set(accountId, startBonus);
      }
      const startOperationId = `bonus:${accountId}`;
      const startDeliveryKey = `${accountId}:${startOperationId}`;
      if (!deliveredPointWelcomes.has(startDeliveryKey) && startBonuses.has(accountId)) {
        const previous = pendingPointWelcomes.get(accountId);
        if (previous?.operationId === startOperationId) {
          if (!claimedPointWelcomes.has(accountId)) pendingPointWelcomes.set(accountId, { ...previous, messageId: welcomes.messageId });
        } else if (previous === undefined) {
          pendingPointWelcomes.set(accountId, {
            accountId,
            operationId: startOperationId,
            messageId: welcomes.messageId,
            text: pointsCatalog[welcomes.language].chat.startBonus(startBonuses.get(accountId) ?? startBonus, welcomes.currencyName),
            kind: "start_bonus",
          });
        }
      }
      const safetyOperationId = `safety-net:${accountId}:${new Date(messageAt).toISOString().slice(0, 10)}`;
      const safetyDeliveryKey = `${accountId}:${safetyOperationId}`;
      if (accountExisted && live && safetyNetRules !== null && !deliveredPointWelcomes.has(safetyDeliveryKey) &&
          (pointBalances.get(accountId) ?? 0) < safetyNetRules.threshold &&
          pendingPointWelcomes.get(accountId)?.kind !== "start_bonus") {
        const previous = pendingPointWelcomes.get(accountId);
        if (previous?.operationId !== safetyOperationId) {
          pointBalances.set(accountId, (pointBalances.get(accountId) ?? 0) + safetyNetRules.amount);
          pendingPointWelcomes.set(accountId, {
            accountId,
            operationId: safetyOperationId,
            messageId: welcomes.messageId,
            text: welcomes.safetyNetText,
            kind: "safety_net",
          });
        } else if (!claimedPointWelcomes.has(accountId)) {
          pendingPointWelcomes.set(accountId, { ...previous, messageId: welcomes.messageId });
        }
      }
      const pendingWelcome = pendingPointWelcomes.get(accountId) ?? null;
      return Promise.resolve({
        accountExisted,
        welcomePending: pendingWelcome !== null,
        startBonus: startBonuses.get(accountId) ?? null,
        pendingWelcome,
      });
    }),
    storePendingPointWelcome: vi.fn((_moduleId: string, welcome: StoredPointWelcome) => {
      const key = `${welcome.accountId}:${welcome.operationId}`;
      if (deliveredPointWelcomes.has(key)) return Promise.resolve();
      if (pendingPointWelcomes.get(welcome.accountId)?.operationId === welcome.operationId) {
        const current = pendingPointWelcomes.get(welcome.accountId);
        if (current !== undefined && !claimedPointWelcomes.has(welcome.accountId)) {
          pendingPointWelcomes.set(welcome.accountId, { ...current, messageId: welcome.messageId });
        }
      } else if (pendingPointWelcomes.get(welcome.accountId) === undefined) {
        pendingPointWelcomes.set(welcome.accountId, welcome);
      }
      return Promise.resolve();
    }),
    getPendingPointWelcome: vi.fn((_moduleId: string, accountId: string) =>
      Promise.resolve(pendingPointWelcomes.get(accountId) ?? null)),
    claimPointWelcome: vi.fn((_moduleId: string, accountId: string, operationId: string, claimId: string) => {
      const note = pendingPointWelcomes.get(accountId);
      if (note === undefined || note.operationId !== operationId) return Promise.resolve(null);
      claimedPointWelcomes.set(accountId, claimId);
      return Promise.resolve(note);
    }),
    releasePointWelcome: vi.fn((_moduleId: string, accountId: string, operationId: string, claimId: string) => {
      if (pendingPointWelcomes.get(accountId)?.operationId === operationId && claimedPointWelcomes.get(accountId) === claimId) {
        claimedPointWelcomes.delete(accountId);
      }
      return Promise.resolve();
    }),
    pointAccount: vi.fn((_moduleId: string, accountId: string) => Promise.resolve(
      pointAccounts.has(accountId)
        ? { accountId, login: accountId, balance: pointBalances.get(accountId) ?? 0 }
        : null,
    )),
    acknowledgePointWelcome: vi.fn((_moduleId: string, accountId: string, operationId: string, claimId?: string) => {
      const note = pendingPointWelcomes.get(accountId);
      if (note?.operationId === operationId && claimId !== undefined && claimedPointWelcomes.get(accountId) === claimId) {
        pendingPointWelcomes.delete(accountId);
        deliveredPointWelcomes.add(`${accountId}:${operationId}`);
        claimedPointWelcomes.delete(accountId);
      }
      return Promise.resolve(undefined);
    }),
    creditPointActivity: vi.fn().mockResolvedValue({ credited: 5 }),
    scheduleModuleAlarm: vi.fn().mockResolvedValue(undefined),
    clearModuleAlarm: vi.fn().mockResolvedValue(undefined),
    getModuleAlarmDeadline: vi.fn().mockResolvedValue(null),
  };
  return {
    DB: database as unknown as D1Database,
    TWITCH_CLIENT_ID: "client-id",
    TWITCH_CLIENT_SECRET: "client-secret",
    TOKEN_ENCRYPTION_KEYS: keyRing,
    CHANNEL: {
      idFromName: (channelId: string) => channelId,
      get: () => channelObject,
    } as unknown as Env["CHANNEL"],
  };
};

const chatResponse = (body: unknown, status = 200) =>
  vi.fn<typeof fetch>().mockImplementation(() => Promise.resolve(
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })));

/** Reads the JSON body of a chat call without blindly casting it. */
const bodyOf = (fetcher: ReturnType<typeof chatResponse>, index = 0): Record<string, unknown> => {
  const body = fetcher.mock.calls[index]?.[1]?.body;
  return typeof body === "string" ? JSON.parse(body) as Record<string, unknown> : {};
};

const requestBodyOf = (body: BodyInit | null | undefined): Record<string, unknown> => {
  if (typeof body !== "string") return {};
  const parsed: unknown = JSON.parse(body);
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : {};
};

const requestedUrl = (input?: RequestInfo | URL): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input?.url ?? "";

const sent = () => chatResponse({ data: [{ is_sent: true, message_id: "nachricht-1" }] });

const withBot = async (database: TestD1Database): Promise<void> => {
  await insertChannel(database, "kanal-a");
  await upsertBotIdentity(database as unknown as D1Database, {
    id: 1,
    userId: "bot-1",
    login: "brobot",
    scopesJson: "[]",
    accessTokenCiphertext: await encryptJson({ token: "bot-token" }, parseKeyRing(keyRing)),
    refreshTokenCiphertext: await encryptJson({ token: "refresh" }, parseKeyRing(keyRing)),
    expiresAt: "2026-09-20T00:00:00.000Z",
    createdAt: NOW,
    updatedAt: NOW,
  });
  await insertAppAccessToken(
    database,
    await encryptJson({ token: "app-token" }, parseKeyRing(keyRing)),
    "2099-09-21T00:00:00.000Z",
    NOW,
    NOW,
  );
};

const eventLog = async (database: TestD1Database) => {
  const result = await database.prepare(
    "SELECT module_id, code, detail_json FROM event_log ORDER BY rowid",
  ).all<{ module_id: string; code: string; detail_json: string }>();
  return result.results;
};

describe("channel timeline ad breaks", () => {
  it("records an ad break only for a connected broadcaster with the ads scope", async () => {
    const database = new TestD1Database();
    try {
      await insertChannel(database, "kanal-a");
      const adEvent = {
        channelId: "kanal-a",
        subscriptionType: "channel.ad_break.begin",
        triggerId: "ad-event-1",
        payload: { started_at: NOW, duration_seconds: 90, requester_user_login: "private-login" },
        receivedAt: NOW,
      };

      await dispatchEventSubNotification(environment(database), adEvent, vi.fn<typeof fetch>(), []);
      await expect(database.prepare(
        "SELECT COUNT(*) AS count FROM channel_timeline_events WHERE kind = 'ad_break'",
      ).first()).resolves.toEqual({ count: 0 });

      await insertLoginIdentityAndSession(database, "kanal-a");
      await dispatchEventSubNotification(environment(database), adEvent, vi.fn<typeof fetch>(), []);
      await expect(database.prepare(
        "SELECT COUNT(*) AS count FROM channel_timeline_events WHERE kind = 'ad_break'",
      ).first()).resolves.toEqual({ count: 0 });

      await database.prepare("UPDATE twitch_login_identity SET scopes_json = ? WHERE user_id = ?")
        .bind(JSON.stringify(["channel:read:ads"]), "kanal-a").run();
      await dispatchEventSubNotification(environment(database), adEvent, vi.fn<typeof fetch>(), []);
      await dispatchEventSubNotification(environment(database), adEvent, vi.fn<typeof fetch>(), []);

      const rows = await database.prepare(
        "SELECT kind, detail_json FROM channel_timeline_events WHERE kind = 'ad_break'",
      ).all<{ kind: string; detail_json: string }>();
      expect(rows.results).toEqual([{
        kind: "ad_break",
        detail_json: JSON.stringify({ durationSeconds: 90, startedAt: NOW }),
      }]);
    } finally {
      database.close();
    }
  });
});

describe("channel timeline metadata observations", () => {
  it("stores each channel.update observation with a null category preserved", async () => {
    const database = new TestD1Database();
    try {
      await insertChannel(database, "kanal-a");
      const { CHANNEL: channel, ...runtime } = environment(database);
      void channel;
      const update = (triggerId: string, receivedAt: string, title: string, categoryId: string, categoryName: string) =>
        dispatchEventSubNotification(runtime, {
          channelId: "kanal-a",
          subscriptionType: "channel.update",
          triggerId,
          payload: { title, category_id: categoryId, category_name: categoryName },
          receivedAt,
        }, vi.fn<typeof fetch>(), []);

      await update("update-1", "2026-10-25T12:00:00.000Z", "Old title", "game-1", "Old category");
      await update("update-2", "2026-10-25T12:01:00.000Z", "New title", "game-2", "New category");
      await update("redelivery-with-new-message-id", "2026-10-25T12:01:00.000Z", "New title", "game-2", "New category");
      await update("update-3", "2026-10-25T12:02:00.000Z", "New title", "", "");

      const rows = await database.prepare(
        `SELECT kind, stream_id, occurred_at, detail_json FROM channel_timeline_events
          WHERE channel_id = ? ORDER BY occurred_at`,
      ).bind("kanal-a").all<{ kind: string; detail_json: string }>();
      expect(rows.results).toEqual([
        { kind: "channel_metadata", stream_id: null, occurred_at: "2026-10-25T12:00:00.000000000Z", detail_json: JSON.stringify({ title: "Old title", category: { id: "game-1", name: "Old category" } }) },
        { kind: "channel_metadata", stream_id: null, occurred_at: "2026-10-25T12:01:00.000000000Z", detail_json: JSON.stringify({ title: "New title", category: { id: "game-2", name: "New category" } }) },
        { kind: "channel_metadata", stream_id: null, occurred_at: "2026-10-25T12:02:00.000000000Z", detail_json: JSON.stringify({ title: "New title", category: null }) },
      ]);
    } finally {
      database.close();
    }
  });
});

describe("channel timeline stream lifecycle", () => {
  it("stores raw lifecycle facts and deduplicates redeliveries with different message ids", async () => {
    const database = new TestD1Database();
    try {
      await insertChannel(database, "kanal-a");
      const runtime = environment(database);
      const dispatch = (triggerId: string, subscriptionType: string, occurredAt: string) =>
        dispatchEventSubNotification(runtime, {
          channelId: "kanal-a",
          subscriptionType,
          triggerId,
          eventSubTimestamp: occurredAt,
          receivedAt: occurredAt,
          payload: subscriptionType === "stream.offline"
            ? { broadcaster_user_id: "kanal-a" }
            : { id: "stream-1", started_at: "2026-10-25T12:00:00.000Z" },
        }, vi.fn<typeof fetch>(), []);

      await dispatch("online-1", "stream.online", "2026-10-25T12:00:00.000Z");
      await dispatch("offline-1", "stream.offline", "2026-10-25T12:05:00.000Z");
      await dispatch("online-2", "stream.online", "2026-10-25T12:09:00.000Z");
      await dispatch("another-message-for-same-fact", "stream.online", "2026-10-25T12:09:00.000Z");

      const rows = await database.prepare(
        `SELECT kind, stream_id, occurred_at, detail_json FROM channel_timeline_events
          WHERE channel_id = ? ORDER BY occurred_at`,
      ).bind("kanal-a").all<{ kind: string; stream_id: string | null; occurred_at: string; detail_json: string }>();
      expect(rows.results).toEqual([
        { kind: "stream_online", stream_id: "stream-1", occurred_at: "2026-10-25T12:00:00.000000000Z", detail_json: JSON.stringify({ startedAt: "2026-10-25T12:00:00.000Z" }) },
        { kind: "stream_offline", stream_id: null, occurred_at: "2026-10-25T12:05:00.000000000Z", detail_json: "{}" },
        { kind: "stream_online", stream_id: "stream-1", occurred_at: "2026-10-25T12:09:00.000000000Z", detail_json: JSON.stringify({ startedAt: "2026-10-25T12:00:00.000Z" }) },
      ]);
    } finally {
      database.close();
    }
  });

  it("continues stream-state updates and module dispatch when the timeline insert fails", async () => {
    const database = new TestD1Database();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await insertChannel(database, "kanal-a");
      await activate(database, "kanal-a", "timeline-test");
      const handler = vi.fn(() => ({ actions: [], diagnostics: [] }));
      const module = fakeModule("timeline-test", handler, ["stream.online"]);
      const failingDatabase = new Proxy(database as unknown as D1Database, {
        get(_target, property) {
          if (property === "prepare") {
            return (sql: string) => {
              if (sql.startsWith("INSERT INTO channel_timeline_events")) {
                return {
                  bind: () => ({ run: () => Promise.reject(new Error("timeline unavailable")) }),
                } as unknown as D1PreparedStatement;
              }
              return database.prepare(sql);
            };
          }
          return Reflect.get(database, property, database) as unknown;
        },
      });

      await expect(dispatchEventSubNotification(
        { ...environment(database), DB: failingDatabase },
        {
          channelId: "kanal-a",
          subscriptionType: "stream.online",
          triggerId: "timeline-write-fails",
          payload: { id: "stream-1", started_at: NOW },
          eventSubTimestamp: NOW,
          receivedAt: NOW,
        },
        vi.fn<typeof fetch>(),
        [module],
      )).resolves.toBeUndefined();

      await expect(database.prepare(
        "SELECT state, stream_id, started_at FROM channel_stream_state WHERE channel_id = ?",
      ).bind("kanal-a").first()).resolves.toEqual({ state: "online", stream_id: "stream-1", started_at: NOW });
      expect(handler).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith("Channel timeline event could not be recorded.", expect.any(Error));
    } finally {
      warn.mockRestore();
      database.close();
    }
  });
});

describe("channel timeline raids", () => {
  const occurredAt = "2026-10-25T12:03:04.123456789Z";
  const raidEvent = (channelId: string, triggerId: string, fromId: string, toId: string) => ({
    channelId,
    subscriptionType: "channel.raid",
    subscriptionVariant: channelId === toId ? "incoming" : "outgoing",
    triggerId,
    payload: {
      from_broadcaster_user_id: fromId,
      from_broadcaster_user_login: "source_login",
      from_broadcaster_user_name: "Source Display",
      to_broadcaster_user_id: toId,
      to_broadcaster_user_login: "target_login",
      to_broadcaster_user_name: "Target Display",
      viewers: 42,
    },
    receivedAt: "2026-10-25T12:03:05.000Z",
    eventSubTimestamp: occurredAt,
  });

  it.each([
    {
      kind: "raid_incoming",
      channelId: "kanal-ziel",
      triggerId: "raid-message-incoming",
      fromId: "kanal-quelle",
      toId: "kanal-ziel",
      expected: { id: "kanal-quelle", login: "source_login", displayName: "Source Display" },
    },
    {
      kind: "raid_outgoing",
      channelId: "kanal-quelle",
      triggerId: "raid-message-outgoing",
      fromId: "kanal-quelle",
      toId: "kanal-ziel",
      expected: { id: "kanal-ziel", login: "target_login", displayName: "Target Display" },
    },
  ])("stores $kind with the partner and viewer count, once per EventSub message id", async ({
    kind, channelId, triggerId, fromId, toId, expected,
  }) => {
    const database = new TestD1Database();
    try {
      await insertChannel(database, channelId);
      const event = raidEvent(channelId, triggerId, fromId, toId);

      await dispatchEventSubNotification(environment(database), event, vi.fn<typeof fetch>(), []);
      await dispatchEventSubNotification(environment(database), event, vi.fn<typeof fetch>(), []);

      const rows = await database.prepare(
        `SELECT event_key, kind, stream_id, occurred_at, detail_json FROM channel_timeline_events
          WHERE channel_id = ?`,
      ).bind(channelId).all<{ event_key: string; kind: string; stream_id: string | null; occurred_at: string; detail_json: string }>();
      expect(rows.results).toEqual([{
        event_key: `${kind}:${triggerId}`,
        kind,
        stream_id: null,
        occurred_at: occurredAt,
        detail_json: JSON.stringify({ viewers: 42, partner: expected }),
      }]);
    } finally {
      database.close();
    }
  });

  it("does not record a raid when the event channel is neither broadcaster", async () => {
    const database = new TestD1Database();
    try {
      await insertChannel(database, "kanal-unbeteiligt");

      await dispatchEventSubNotification(
        environment(database),
        raidEvent("kanal-unbeteiligt", "raid-message-foreign", "kanal-quelle", "kanal-ziel"),
        vi.fn<typeof fetch>(),
        [],
      );

      await expect(database.prepare(
        "SELECT COUNT(*) AS count FROM channel_timeline_events WHERE channel_id = ?",
      ).bind("kanal-unbeteiligt").first()).resolves.toEqual({ count: 0 });
    } finally {
      database.close();
    }
  });

  it("continues module dispatch when the raid timeline insert fails", async () => {
    const database = new TestD1Database();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await insertChannel(database, "kanal-ziel");
      await activate(database, "kanal-ziel", "raid-timeline-test");
      const handler = vi.fn(() => ({ actions: [], diagnostics: [] }));
      const module = fakeModule("raid-timeline-test", handler, ["channel.raid"]);
      const failingDatabase = new Proxy(database as unknown as D1Database, {
        get(_target, property) {
          if (property === "prepare") {
            return (sql: string) => {
              if (sql.startsWith("INSERT INTO channel_timeline_events")) {
                return {
                  bind: () => ({ run: () => Promise.reject(new Error("timeline unavailable")) }),
                } as unknown as D1PreparedStatement;
              }
              return database.prepare(sql);
            };
          }
          return Reflect.get(database, property, database) as unknown;
        },
      });

      await expect(dispatchEventSubNotification(
        { ...environment(database), DB: failingDatabase },
        raidEvent("kanal-ziel", "raid-message-write-fails", "kanal-quelle", "kanal-ziel"),
        vi.fn<typeof fetch>(),
        [module],
      )).resolves.toBeUndefined();

      expect(handler).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith("Channel timeline event could not be recorded.", expect.any(Error));
    } finally {
      warn.mockRestore();
      database.close();
    }
  });
});

/** Registers every registry module as enabled; dispatch reads from the database. */
const activate = async (database: TestD1Database, channelId: string, moduleId: string): Promise<void> => {
  await database.prepare(
    "INSERT INTO channel_modules (channel_id, module_id, enabled, settings) VALUES (?, ?, 1, '{\"prefix\":\"!\"}')",
  ).bind(channelId, moduleId).run();
};

const runDispatch = async (
  database: TestD1Database,
  registry: readonly BotModule[],
  fetcher: typeof fetch,
  channelId = "kanal-a",
  subscriptionType = CHAT_TYPE,
  payload: Readonly<Record<string, unknown>> = {
    message: { text: "!hallo" },
    chatter_user_id: "user-1",
    chatter_user_login: "alice",
  },
) => {
  for (const module of registry) await activate(database, channelId, module.id);
  return dispatchEventSubNotification(
  environment(database),
  {
    channelId,
    subscriptionType,
    triggerId: "ausloeser-1",
    payload,
    receivedAt: NOW,
  },
    fetcher,
    registry,
  );
};

describe("channel default chat target dispatch", () => {
  it("resolves targetless chat actions from the latest channel default", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      const module = fakeModule("default-target", () => ({
        actions: [{ kind: "chat", text: "Hello from the channel default", automated: false }],
        diagnostics: [],
      }));
      await activate(database, "kanal-a", module.id);
      await database.prepare("UPDATE channels SET default_chat_target = 'all_chats' WHERE channel_id = 'kanal-a'").run();
      const fetcher = sent();
      const dispatch = (triggerId: string) => dispatchEventSubNotification(environment(database), {
        channelId: "kanal-a",
        subscriptionType: CHAT_TYPE,
        triggerId,
        payload: { message: { text: "Hello" }, chatter_user_id: "viewer-1" },
        receivedAt: NOW,
      }, fetcher, [module]);

      await dispatch("first-message");
      await database.prepare("UPDATE channels SET default_chat_target = 'source_only' WHERE channel_id = 'kanal-a'").run();
      await dispatch("second-message");

      expect(bodyOf(fetcher, 0)).toMatchObject({ for_source_only: false });
      expect(bodyOf(fetcher, 1)).toMatchObject({ for_source_only: true });
    } finally {
      database.close();
    }
  });

  it("reads the channel default again for each targetless send in one action batch", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      const module = fakeModule("default-target-batch", () => ({
        actions: [
          { kind: "chat", text: "First message", automated: false },
          { kind: "chat", text: "Second message", automated: false },
        ],
        diagnostics: [],
      }));
      await activate(database, "kanal-a", module.id);
      await database.prepare("UPDATE channels SET default_chat_target = 'all_chats' WHERE channel_id = 'kanal-a'").run();
      let sendCount = 0;
      const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => {
        sendCount += 1;
        if (sendCount === 1) {
          await database.prepare("UPDATE channels SET default_chat_target = 'source_only' WHERE channel_id = 'kanal-a'").run();
        }
        return new Response(JSON.stringify({ data: [{ is_sent: true, message_id: `message-${String(sendCount)}` }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });

      await dispatchEventSubNotification(environment(database), {
        channelId: "kanal-a",
        subscriptionType: CHAT_TYPE,
        triggerId: "two-targetless-sends",
        payload: { message: { text: "Hello" }, chatter_user_id: "viewer-1" },
        receivedAt: NOW,
      }, fetcher, [module]);

      expect(bodyOf(fetcher, 0)).toMatchObject({ for_source_only: false });
      expect(bodyOf(fetcher, 1)).toMatchObject({ for_source_only: true });
    } finally {
      database.close();
    }
  });
});

describe("chat message text normalization", () => {
  it("matches a configured text command with an invisible suffix", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      await activate(database, "kanal-a", textCommandModule.id);
      const repository = createTextCommandRepository(
        database as unknown as D1Database,
        () => ({ sql: "AND 1 = 1", values: [] }),
      );
      await repository.create({
        channelId: "kanal-a",
        name: "hello",
        text: "Hello from the command",
        kind: "text",
        cooldownSeconds: 0,
        now: NOW,
      }, { userId: "member-1" });
      const fetcher = sent();

      await dispatchEventSubNotification(environment(database), {
        channelId: "kanal-a",
        subscriptionType: CHAT_TYPE,
        triggerId: "text-command-invisible-suffix",
        payload: {
          broadcaster_user_id: "kanal-a",
          broadcaster_user_login: "kanal-a",
          chatter_user_id: "viewer-1",
          chatter_user_login: "viewer",
          message_id: "text-command-message",
          message: { text: "!hello\u{E0000}", fragments: [{ type: "text", text: "!hello\u{E0000}" }] },
        },
        receivedAt: NOW,
        eventSubTimestamp: NOW,
      }, fetcher, [textCommandModule]);

      expect(bodyOf(fetcher)).toMatchObject({ message: "Hello from the command" });
    } finally {
      database.close();
    }
  });

  it("cleans invisible suffixes before modules match commands and answers", async () => {
    const database = new TestD1Database();
    try {
      await insertChannel(database, "kanal-a");
      const observations: {
        text: string;
        slotStake: ReturnType<typeof parseSlotStake>;
        textCommand: ReturnType<typeof commandFromMessage>;
        pointsCommand: boolean;
        quizAnswer: boolean;
        fragments?: unknown;
      }[] = [];
      const module = fakeModule("chat-text-normalization", (event) => {
        const message = event.payload.message;
        const text = typeof message === "object" && message !== null && !Array.isArray(message) &&
          typeof Reflect.get(message, "text") === "string" ? Reflect.get(message, "text") as string : "";
        observations.push({
          text,
          slotStake: parseSlotStake(text, DEFAULT_EMOTE_SLOT_SETTINGS),
          textCommand: commandFromMessage(text),
          pointsCommand: text.toLowerCase().split(/\s+/u, 1)[0] === "!punkte",
          quizAnswer: /^[1-4]$/u.test(text),
          ...(typeof message === "object" && message !== null && !Array.isArray(message) &&
            Array.isArray(Reflect.get(message, "fragments")) ? { fragments: Reflect.get(message, "fragments") } : {}),
        });
        return { actions: [], diagnostics: [] };
      });
      await activate(database, "kanal-a", module.id);

      for (const [index, text] of [
        "!slot \u{E0000}",
        "!hello\u{E0000}",
        "!punkte\u{E0000}",
        "2\u{E0000}",
        "👨‍👩‍👧‍👦",
        "\u{E0000}A\u034fB\u200bC\u200cD\u200dE\u2060F\ufeff",
      ]
        .entries()) {
        await dispatchEventSubNotification(environment(database), {
          channelId: "kanal-a",
          subscriptionType: CHAT_TYPE,
          triggerId: `invisible-suffix-${String(index)}`,
          payload: {
            chatter_user_id: "viewer-1",
            chatter_user_login: "viewer",
            message: {
              text,
              ...(index === 0 ? { fragments: [{ type: "text", text }] } : {}),
            },
          },
          receivedAt: NOW,
        }, vi.fn<typeof fetch>(), [module]);
      }

      expect(observations).toMatchObject([
        { text: "!slot", slotStake: { ok: true, stake: 50 }, fragments: [{ type: "text", text: "!slot" }] },
        { text: "!hello", textCommand: { kind: "command", name: "hello" } },
        { text: "!punkte", pointsCommand: true },
        { text: "2", quizAnswer: true },
        { text: "👨‍👩‍👧‍👦" },
        { text: "ABCDEF" },
      ]);
    } finally {
      database.close();
    }
  });
});

describe("unknown text command hint", () => {
  const srModule: BotModule = {
    ...silentModule("song_requests"),
    chatCommands: [{
      name: "!sr",
      syntax: "!sr <song>",
      description: { en: "Request a song", de: "Song wünschen" },
      minimumChatStatus: "everyone",
    }],
  };
  const unknownCodes = async (text: string, enableSr: boolean): Promise<string[]> => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      await activate(database, "kanal-a", textCommandModule.id);
      if (enableSr) await activate(database, "kanal-a", srModule.id);
      await dispatchEventSubNotification(environment(database), {
        channelId: "kanal-a",
        subscriptionType: CHAT_TYPE,
        triggerId: "unknown-hint",
        payload: { message: { text }, chatter_user_id: "viewer-1", chatter_user_login: "viewer", message_id: "m-1" },
        receivedAt: NOW,
      }, sent(), [textCommandModule, srModule]);
      return (await eventLog(database)).map((row) => row.code).filter((code) => code === "text_commands.unknown");
    } finally {
      database.close();
    }
  };

  it("stays silent for a command an enabled module claims", async () => {
    expect(await unknownCodes("!sr some song", true)).toEqual([]);
  });

  it("still logs a command nobody claims", async () => {
    expect(await unknownCodes("!doesnotexist", true)).toEqual(["text_commands.unknown"]);
  });

  it("still logs a command whose owning module is disabled", async () => {
    expect(await unknownCodes("!sr some song", false)).toEqual(["text_commands.unknown"]);
  });
});

describe("module selection", () => {
  it("skips disabled modules", () => {
    const { matches } = selectModulesForEvent(
      [activation("modul-a", false)],
      CHAT_TYPE,
      [silentModule("modul-a")],
    );
    expect(matches).toEqual([]);
  });

  it("keeps only mandatory modules while a channel is paused", () => {
    const mandatory = { ...silentModule("mandatory"), mandatory: true };
    const regular = silentModule("regular");
    const { matches } = selectModulesForEvent(
      [activation("mandatory"), activation("regular")],
      CHAT_TYPE,
      [mandatory, regular],
      true,
    );
    expect(matches.map(({ module }) => module.id)).toEqual(["mandatory"]);
  });

  it("ensures pause-safe polling alarms without marking polling active", async () => {
    const database = new TestD1Database();
    try {
      await insertChannel(database, "kanal-a");
      await activate(database, "kanal-a", "belabox");
      await database.prepare(
        `INSERT INTO module_secrets
          (channel_id, module_id, name, ciphertext, key_id, revision, updated_at, updated_by)
         VALUES ('kanal-a', 'belabox', ?, 'ciphertext', 'test', 1, ?, 'tester')`,
      ).bind(BELABOX_STATS_URL_SECRET, new Date().toISOString()).run();
      await database.prepare(
        "UPDATE channel_modules SET settings = ? WHERE channel_id = 'kanal-a' AND module_id = 'belabox'",
      ).bind(JSON.stringify({ mode: "interval", intervalSeconds: 15 })).run();
      const unrelated = fakeModule("unrelated", vi.fn(() => ({ actions: [], diagnostics: [] })), ["stream.online"]);
      await activate(database, "kanal-a", unrelated.id);
      const now = new Date().toISOString();
      await database.prepare(
        "INSERT INTO channel_controls (channel_id, paused, updated_at) VALUES ('kanal-a', 1, ?)",
      ).bind(now).run();
      const environmentValue = environment(database);

      await dispatchEventSubNotification(environmentValue, {
        channelId: "kanal-a",
        subscriptionType: "stream.online",
        triggerId: "paused-online",
        payload: { id: "stream-paused", started_at: now },
        receivedAt: now,
      }, sent(), [belaboxModule, unrelated]);

      await expect(database.prepare(
        "SELECT polling, stream_id FROM belabox_status WHERE channel_id = 'kanal-a'",
      ).first()).resolves.toBeNull();
      expect(unrelated.handleEvent).not.toHaveBeenCalled();
      expect(environmentValue.CHANNEL.get(environmentValue.CHANNEL.idFromName("kanal-a")).scheduleModuleAlarm)
        .toHaveBeenCalledWith("belabox", "poll", "poll", expect.any(Number));
      await expect(database.prepare(
        "SELECT paused FROM channel_controls WHERE channel_id = 'kanal-a'",
      ).first()).resolves.toEqual({ paused: 1 });
    } finally {
      database.close();
    }
  });

  it("skips modules not responsible for this event type", () => {
    const { matches } = selectModulesForEvent(
      [activation("modul-a")],
      CHAT_TYPE,
      [fakeModule("modul-a", () => ({ actions: [], diagnostics: [] }), ["channel.raid"])],
    );
    expect(matches).toEqual([]);
  });

  it.each(["vip", "unvip"] as const)("dispatches paused temporary-VIP %s lifecycle events and propagates queue failures", async (action) => {
    const database = new TestD1Database();
    try {
      await insertChannel(database, "kanal-a");
      await activate(database, "kanal-a", "temp_vips");
      await database.prepare(
        "UPDATE channel_modules SET settings = ? WHERE channel_id = 'kanal-a' AND module_id = 'temp_vips'",
      ).bind(JSON.stringify(DEFAULT_TEMP_VIPS_SETTINGS)).run();
      await database.prepare(
        "INSERT INTO channel_controls (channel_id, paused, updated_at) VALUES ('kanal-a', 1, ?)",
      ).bind(NOW).run();
      const handleEvent = vi.spyOn(tempVipsModule, "handleEvent")
        .mockRejectedValue(new Error("durable moderation enqueue failed"));
      try {
        await expect(dispatchEventSubNotification(environment(database), {
          channelId: "kanal-a",
          subscriptionType: "channel.moderate",
          triggerId: `paused-temp-vip-${action}`,
          payload: {
            action,
            moderator_user_id: "moderator-1",
            [action]: { user: { user_id: "user-1", user_login: "viewer", user_name: "Viewer" } },
          },
          receivedAt: NOW,
          eventSubTimestamp: NOW,
        }, sent(), [tempVipsModule])).rejects.toThrow("durable moderation enqueue failed");
        expect(handleEvent).toHaveBeenCalledTimes(1);
      } finally {
        handleEvent.mockRestore();
      }
    } finally {
      database.close();
    }
  });

  it("writes one channel-events moderation entry when temporary-VIP dispatch retries the same EventSub message", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const database = new TestD1Database();
    try {
      await insertChannel(database, "kanal-a");
      await activate(database, "kanal-a", "temp_vips");
      await database.prepare(
        "UPDATE channel_modules SET settings = ? WHERE channel_id = 'kanal-a' AND module_id = 'temp_vips'",
      ).bind(JSON.stringify(DEFAULT_TEMP_VIPS_SETTINGS)).run();

      const runtime = environment(database);
      const channel = runtime.CHANNEL.get(runtime.CHANNEL.idFromName("kanal-a")) as unknown as {
        handleTempVipModeration: () => Promise<{ status: string }>;
      };
      const handleTempVipModeration = vi.fn()
        .mockRejectedValueOnce(new Error("durable moderation enqueue failed"))
        .mockResolvedValue({ status: "ignored" });
      channel.handleTempVipModeration = handleTempVipModeration;
      const event = {
        channelId: "kanal-a",
        subscriptionType: "channel.moderate",
        triggerId: "eventsub-moderation-retry-1",
        payload: {
          action: "vip",
          moderator_user_id: "moderator-1",
          vip: { user_id: "user-1", user_login: "viewer", user_name: "Viewer" },
        },
        receivedAt: NOW,
        eventSubTimestamp: NOW,
      };

      await expect(dispatchEventSubNotification(runtime, event, sent(), [channelEventsModule, tempVipsModule]))
        .rejects.toThrow("durable moderation enqueue failed");
      await dispatchEventSubNotification(runtime, event, sent(), [channelEventsModule, tempVipsModule]);

      const entries = await eventLog(database);
      expect(entries.filter(({ module_id, code }) =>
        module_id === "channel_events" && code.startsWith("channel_events.moderation.")).length).toBe(1);
      expect(handleTempVipModeration).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      database.close();
    }
  });

  it("reports an activation the registry doesn't know", () => {
    const { matches, unknownModules } = selectModulesForEvent([activation("verschwunden")], CHAT_TYPE, []);
    expect(matches).toEqual([]);
    expect(unknownModules).toEqual(["verschwunden"]);
  });

  it("tracks active chatters only for enabled registered declarations", () => {
    const tracker = { ...silentModule("tracker"), needsActiveChatters: true };
    expect(needsActiveChatterTracking([], [tracker])).toBe(false);
    expect(needsActiveChatterTracking([activation("tracker", false)], [tracker])).toBe(false);
    expect(needsActiveChatterTracking([activation("tracker")], [tracker])).toBe(true);
    expect(needsActiveChatterTracking([activation("unknown")], [tracker])).toBe(false);
    expect(needsActiveChatterTracking([activation("tracker", false)], [{ ...tracker, mandatory: true }])).toBe(true);
  });
});

describe("dispatch and execution", () => {
  it("keeps the welcome off an unrelated !vote response and appends it to an unthreaded game-module response (protects=only points and points-dependent modules carry the welcome, which stays pending until then and is acknowledged after delivery even without Twitch threading; fails_when=a module without requiresModules points gets the note or acknowledgement, or the dispatcher requires replyToMessageId; no_claim=chat delivery uses the test HTTP transport and the vote handler stands in for a game module)", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      await activate(database, "kanal-a", pointsModule.id);
      await activate(database, "kanal-a", chatVotingModule.id);
      await database.prepare("UPDATE channel_modules SET settings = ? WHERE channel_id = ? AND module_id = ?")
        .bind(JSON.stringify(DEFAULT_POINTS_SETTINGS), "kanal-a", pointsModule.id).run();
      await database.prepare("UPDATE channel_modules SET settings = ? WHERE channel_id = ? AND module_id = ?")
        .bind(JSON.stringify(DEFAULT_CHAT_VOTING_SETTINGS), "kanal-a", chatVotingModule.id).run();
      const runtime = environment(database);
      const fetcher = sent();

      await dispatchEventSubNotification(runtime, {
        channelId: "kanal-a",
        subscriptionType: CHAT_TYPE,
        triggerId: "unthreaded-vote-welcome",
        payload: {
          broadcaster_user_id: "kanal-a",
          broadcaster_user_login: "kanal_demo",
          chatter_user_id: "viewer-1",
          chatter_user_login: "nachtfalke",
          message_id: "vote-message-486",
          badges: [{ set_id: "moderator", id: "1", info: "" }],
          message: { text: "!vote help", fragments: [{ type: "text", text: "!vote help" }] },
        },
        receivedAt: NOW,
        eventSubTimestamp: NOW,
      }, fetcher, [pointsModule, chatVotingModule]);

      const startBonus = pointsCatalog.de.chat.startBonus(100, DEFAULT_POINTS_SETTINGS.currencyName);
      const chatBody = fetcher.mock.calls.map((_call, index) => bodyOf(fetcher, index))
        .find((body) => typeof body.message === "string");
      expect(String(chatBody?.message)).toContain("!vote");
      expect(String(chatBody?.message)).not.toContain(startBonus);
      const object = runtime.CHANNEL.get(runtime.CHANNEL.idFromName("kanal-a")) as unknown as {
        acknowledgePointWelcome: ReturnType<typeof vi.fn>;
        setGameModuleGate: ReturnType<typeof vi.fn>;
      };
      expect(object.acknowledgePointWelcome).not.toHaveBeenCalled();

      object.setGameModuleGate = vi.fn().mockResolvedValue(undefined);
      const gameVoting: typeof chatVotingModule = { ...chatVotingModule, requiresModules: ["points"] };
      const gameFetcher = sent();
      await dispatchEventSubNotification(runtime, {
        channelId: "kanal-a",
        subscriptionType: CHAT_TYPE,
        triggerId: "unthreaded-game-welcome",
        payload: {
          broadcaster_user_id: "kanal-a",
          broadcaster_user_login: "kanal_demo",
          chatter_user_id: "viewer-1",
          chatter_user_login: "nachtfalke",
          message_id: "game-message-589",
          badges: [{ set_id: "moderator", id: "1", info: "" }],
          message: { text: "!vote help", fragments: [{ type: "text", text: "!vote help" }] },
        },
        receivedAt: NOW,
        eventSubTimestamp: NOW,
      }, gameFetcher, [pointsModule, gameVoting]);

      const gameBody = gameFetcher.mock.calls.map((_call, index) => bodyOf(gameFetcher, index))
        .find((body) => typeof body.message === "string");
      expect(String(gameBody?.message)).toContain("!vote");
      expect(String(gameBody?.message)).toContain(startBonus);
      expect(String(gameBody?.message).split(startBonus)).toHaveLength(2);
      expect(gameBody).not.toHaveProperty("reply_parent_message_id");
      expect(object.acknowledgePointWelcome).toHaveBeenCalledOnce();
      expect(object.acknowledgePointWelcome).toHaveBeenCalledWith(
        "points", "viewer-1", "bonus:viewer-1", "dispatch:unthreaded-game-welcome:chat_voting:0",
      );
    } finally {
      database.close();
    }
  });

  it("sends a real points chat event as a threaded welcome reply (protects=the first-contact note stays on the viewer's matching bot reply; fails_when=the note is omitted or sent as a separate message; no_claim=chat delivery uses the test HTTP transport)", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      await activate(database, "kanal-a", pointsModule.id);
      await database.prepare("UPDATE channel_modules SET settings = ? WHERE channel_id = ? AND module_id = ?")
        .bind(JSON.stringify(DEFAULT_POINTS_SETTINGS), "kanal-a", pointsModule.id).run();
      const runtime = environment(database);
      const fetcher = sent();

      await dispatchEventSubNotification(runtime, {
        channelId: "kanal-a",
        subscriptionType: CHAT_TYPE,
        triggerId: "twitch-chat-message-486",
        payload: {
          broadcaster_user_id: "kanal-a",
          broadcaster_user_login: "kanal_demo",
          chatter_user_id: "viewer-1",
          chatter_user_login: "nachtfalke",
          message_id: "twitch-message-486",
          message: { text: "!spiele\u{E0000}", fragments: [{ type: "text", text: "!spiele\u{E0000}" }] },
        },
        receivedAt: NOW,
        eventSubTimestamp: NOW,
      }, fetcher, [pointsModule]);

      const chatBody = fetcher.mock.calls.map((_call, index) => bodyOf(fetcher, index))
        .find((body) => typeof body.message === "string");
      expect(typeof chatBody?.message).toBe("string");
      expect(String(chatBody?.message)).toContain("Startguthaben 100 Punkte");
      expect(chatBody?.reply_parent_message_id).toBe("twitch-message-486");
      const object = runtime.CHANNEL.get(runtime.CHANNEL.idFromName("kanal-a")) as unknown as {
        acknowledgePointWelcome: ReturnType<typeof vi.fn>;
      };
      expect(object.acknowledgePointWelcome).toHaveBeenCalledWith(
        "points", "viewer-1", "bonus:viewer-1", "dispatch:twitch-chat-message-486:points:0",
      );
    } finally {
      database.close();
    }
  });

  it("keeps the welcome off a threaded moderation follow-up (protects=moderation follow-up replies never carry the points welcome and never acknowledge it so it stays pending; fails_when=a threaded timeout reply gets the welcome text or acknowledgePointWelcome is called; no_claim=Helix and chat responses use HTTP doubles)", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      await database.prepare(
        `INSERT INTO bot_channel_status (channel_id, is_moderator, checked_at, reason)
         VALUES ('kanal-a', 1, ?, NULL)`,
      ).bind(NOW).run();
      await activate(database, "kanal-a", pointsModule.id);
      await database.prepare("UPDATE channel_modules SET settings = ? WHERE channel_id = ? AND module_id = ?")
        .bind(JSON.stringify(DEFAULT_POINTS_SETTINGS), "kanal-a", pointsModule.id).run();
      const module = fakeModule("moderation-no-welcome", () => ({
        actions: [{
          kind: "timeout",
          userId: "fictional-viewer-timeout",
          durationSeconds: 30,
          reason: "test",
          onSuccess: { kind: "chat", text: "Timeout applied", replyToMessageId: "twitch-message-mod" },
        }],
        diagnostics: [],
      }));
      await activate(database, "kanal-a", module.id);
      const runtime = environment(database);
      const fetcher = vi.fn<typeof fetch>().mockImplementation((input) => Promise.resolve(
        requestedUrl(input).includes("/helix/moderation/bans")
          ? new Response(null, { status: 204 })
          : new Response(JSON.stringify({ data: [{ is_sent: true }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })));

      await dispatchEventSubNotification(runtime, {
        channelId: "kanal-a",
        subscriptionType: CHAT_TYPE,
        triggerId: "moderation-no-welcome",
        payload: {
          broadcaster_user_id: "kanal-a",
          broadcaster_user_login: "kanal_demo",
          chatter_user_id: "viewer-1",
          chatter_user_login: "nachtfalke",
          message_id: "twitch-message-mod",
          message: { text: "hello", fragments: [{ type: "text", text: "hello" }] },
        },
        receivedAt: NOW,
        eventSubTimestamp: NOW,
      }, fetcher, [pointsModule, module]);

      const chatBodies = fetcher.mock.calls.map((_call, index) => bodyOf(fetcher, index))
        .filter((body) => typeof body.message === "string");
      expect(chatBodies).toHaveLength(1);
      expect(String(chatBodies[0]?.message)).toContain("Timeout applied");
      expect(String(chatBodies[0]?.message)).not.toContain(pointsCatalog.de.chat.startBonus(100, DEFAULT_POINTS_SETTINGS.currencyName));
      const object = runtime.CHANNEL.get(runtime.CHANNEL.idFromName("kanal-a")) as unknown as {
        acknowledgePointWelcome: ReturnType<typeof vi.fn>;
      };
      expect(object.acknowledgePointWelcome).not.toHaveBeenCalled();
    } finally {
      database.close();
    }
  });

  it.each(["mute", "pause"] as const)(
    "suppresses a threaded moderation reply with a welcome note after %s activates (protects=moderation follow-ups recheck channel controls after welcome decoration; fails_when=the reply is sent after mute or pause activates during Helix; no_claim=Helix and chat responses use controlled HTTP doubles)",
    async (control) => {
      const database = new TestD1Database();
      try {
        await withBot(database);
        await database.prepare(
          `INSERT INTO bot_channel_status (channel_id, is_moderator, checked_at, reason)
           VALUES ('kanal-a', 1, ?, NULL)`,
        ).bind(NOW).run();
        await activate(database, "kanal-a", pointsModule.id);
        await database.prepare("UPDATE channel_modules SET settings = ? WHERE channel_id = ? AND module_id = ?")
          .bind(JSON.stringify(DEFAULT_POINTS_SETTINGS), "kanal-a", pointsModule.id).run();
        const module = fakeModule(`moderation-welcome-${control}`, () => ({
          actions: [{
            kind: "timeout",
            userId: `fictional-viewer-${control}`,
            durationSeconds: 30,
            reason: "test",
            onSuccess: {
              kind: "chat",
              text: "Timeout applied",
              replyToMessageId: "twitch-message-welcome",
            },
          }],
          diagnostics: [],
        }));
        await activate(database, "kanal-a", module.id);
        const runtime = environment(database);
        let markHelixStarted!: () => void;
        const helixStarted = new Promise<void>((resolve) => { markHelixStarted = resolve; });
        let releaseHelix!: (response: Response) => void;
        const helixResponse = new Promise<Response>((resolve) => { releaseHelix = resolve; });
        const fetcher = vi.fn<typeof fetch>().mockImplementation((input) => {
          if (requestedUrl(input).includes("/helix/moderation/bans")) {
            markHelixStarted();
            return helixResponse;
          }
          return Promise.resolve(new Response(JSON.stringify({ data: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }));
        });
        const dispatch = dispatchEventSubNotification(runtime, {
          channelId: "kanal-a",
          subscriptionType: CHAT_TYPE,
          triggerId: `moderation-welcome-${control}`,
          payload: {
            broadcaster_user_id: "kanal-a",
            broadcaster_user_login: "kanal_demo",
            chatter_user_id: "viewer-1",
            chatter_user_login: "nachtfalke",
            message_id: "twitch-message-welcome",
            message: { text: "hello", fragments: [{ type: "text", text: "hello" }] },
          },
          receivedAt: NOW,
          eventSubTimestamp: NOW,
        }, fetcher, [pointsModule, module]);

        await helixStarted;
        const muted = control === "mute" ? 1 : 0;
        const paused = control === "pause" ? 1 : 0;
        await database.prepare(
          `INSERT INTO channel_controls (channel_id, muted, paused, updated_at) VALUES ('kanal-a', ?, ?, ?)
           ON CONFLICT(channel_id) DO UPDATE SET muted = excluded.muted, paused = excluded.paused, updated_at = excluded.updated_at`,
        ).bind(muted, paused, NOW).run();
        releaseHelix(new Response(null, { status: 204 }));
        await dispatch;

        expect(fetcher.mock.calls.filter(([input]) => requestedUrl(input).includes("/helix/chat/messages"))).toHaveLength(0);
        await expect(eventLog(database)).resolves.toMatchObject([
          { code: "host.timeout.applied" },
          {
            code: "host.action.suppressed",
            detail_json: JSON.stringify({ action: "chat", reason: control === "mute" ? "channel_muted" : "channel_paused" }),
          },
        ]);
      } finally {
        database.close();
      }
    },
  );

  it("uses the booked bonus in a pending welcome after the setting changes (protects=welcome notes report the amount already credited to first contact; fails_when=a later setting is reported as the old booking; no_claim=the dispatch fixture preserves the first operation's stored welcome payload)", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      await activate(database, "kanal-a", pointsModule.id);
      await database.prepare("UPDATE channel_modules SET settings = ? WHERE channel_id = ? AND module_id = ?")
        .bind(JSON.stringify(DEFAULT_POINTS_SETTINGS), "kanal-a", pointsModule.id).run();
      const runtime = environment(database);
      const fetcher = sent();
      const sendEvent = (triggerId: string, messageId: string, text: string) => dispatchEventSubNotification(runtime, {
        channelId: "kanal-a",
        subscriptionType: CHAT_TYPE,
        triggerId,
        payload: {
          broadcaster_user_id: "kanal-a",
          broadcaster_user_login: "kanal_demo",
          chatter_user_id: "viewer-1",
          chatter_user_login: "nachtfalke",
          message_id: messageId,
          message: { text, fragments: [{ type: "text", text }] },
        },
        receivedAt: NOW,
        eventSubTimestamp: NOW,
      }, fetcher, [pointsModule]);

      await sendEvent("silent-first-contact", "first-contact-message", "hello");
      await database.prepare("UPDATE channel_modules SET settings = ? WHERE channel_id = ? AND module_id = ?")
        .bind(JSON.stringify({ ...DEFAULT_POINTS_SETTINGS, startBonus: 200 }), "kanal-a", pointsModule.id).run();
      await sendEvent("next-command", "next-command-message", "!spiele");

      const chatBody = fetcher.mock.calls.map((_call, index) => bodyOf(fetcher, index))
        .find((body) => typeof body.message === "string");
      expect(String(chatBody?.message)).toContain("Startguthaben 100 Punkte");
      expect(String(chatBody?.message)).not.toContain("Startguthaben 200 Punkte");
      expect(chatBody?.reply_parent_message_id).toBe("next-command-message");
    } finally {
      database.close();
    }
  });

  it("records active and recent chatter activity when tracking is declared", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      const tracker = { ...silentModule("tracker"), needsActiveChatters: true };
      await activate(database, "kanal-a", tracker.id);
      const runtime = environment(database);

      await dispatchEventSubNotification(runtime, {
        channelId: "kanal-a",
        subscriptionType: CHAT_TYPE,
        triggerId: "activity-trigger",
        payload: { message: { text: "hello" }, chatter_user_id: "viewer-1", chatter_user_login: "viewer-a", chatter_user_name: "Viewer A" },
        receivedAt: NOW,
      }, vi.fn<typeof fetch>(), [tracker]);

      const object = runtime.CHANNEL.get(runtime.CHANNEL.idFromName("kanal-a")) as unknown as {
        recordChatActivity: ReturnType<typeof vi.fn>;
        recordRecentChatter: ReturnType<typeof vi.fn>;
      };
      expect(object.recordChatActivity).toHaveBeenCalledTimes(1);
      expect(object.recordChatActivity).toHaveBeenCalledWith("viewer-1", true);
      expect(object.recordRecentChatter).toHaveBeenCalledWith({ userId: "viewer-1", login: "viewer-a", displayName: "Viewer A" });
    } finally {
      database.close();
    }
  });

  it("records recent chatters even when no module requests active chatter counts", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      const tracker = silentModule("tracker");
      const runtime = environment(database);

      await dispatchEventSubNotification(runtime, {
        channelId: "kanal-a",
        subscriptionType: CHAT_TYPE,
        triggerId: "recent-chatter-trigger",
        payload: { message: { text: "hello" }, chatter_user_id: "viewer-1", chatter_user_login: "viewer-a", chatter_user_name: "Viewer A" },
        receivedAt: NOW,
      }, vi.fn<typeof fetch>(), [tracker]);

      const object = runtime.CHANNEL.get(runtime.CHANNEL.idFromName("kanal-a")) as unknown as {
        recordChatActivity: ReturnType<typeof vi.fn>;
        recordRecentChatter: ReturnType<typeof vi.fn>;
      };
      expect(object.recordChatActivity).toHaveBeenCalledWith("viewer-1", false);
      expect(object.recordRecentChatter).toHaveBeenCalledWith({ userId: "viewer-1", login: "viewer-a", displayName: "Viewer A" });
    } finally {
      database.close();
    }
  });

  it("counts live chat messages and emote fragments while excluding bot echoes", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      await writeEventSubStreamState(
        database as unknown as D1Database,
        "kanal-a",
        "online",
        NOW,
        NOW,
        "live-1",
      );
      const runtime = environment(database);
      const event = (triggerId: string, chatterId: string) => ({
        channelId: "kanal-a",
        subscriptionType: CHAT_TYPE,
        triggerId,
        payload: {
          chatter_user_id: chatterId,
          message: {
            fragments: [
              { type: "text", text: "hi" },
              { type: "emote", text: "Kappa" },
              { type: "emote", text: "Pog" },
            ],
          },
        },
        receivedAt: "2026-09-19T12:07:41.000Z",
      });

      await dispatchEventSubNotification(runtime, event("bot-echo", "bot-1"), vi.fn<typeof fetch>(), [statisticsModule]);
      await dispatchEventSubNotification(runtime, event("viewer-message", "viewer-1"), vi.fn<typeof fetch>(), [statisticsModule]);

      const object = runtime.CHANNEL.get(runtime.CHANNEL.idFromName("kanal-a")) as unknown as {
        recordChatActivity: ReturnType<typeof vi.fn>;
      };
      expect(object.recordChatActivity).toHaveBeenCalledTimes(1);
      expect(object.recordChatActivity).toHaveBeenCalledWith("viewer-1", true, {
        windowStart: "2026-09-19T12:05:00.000Z",
        receivedAt: "2026-09-19T12:07:41.000Z",
        emotes: 2,
        streamId: "live-1",
        textFragments: ["hi", "Kappa", "Pog"],
        chatterUserId: "viewer-1",
        chatterUserLogin: null,
        messageText: null,
      });
    } finally {
      database.close();
    }
  });

  it("forwards command and excluded-login details to the word counter", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      await writeEventSubStreamState(
        database as unknown as D1Database,
        "kanal-a",
        "online",
        NOW,
        NOW,
        "live-words",
      );
      const runtime = environment(database);
      const send = (triggerId: string, login: string, messageText: string) => dispatchEventSubNotification(runtime, {
        channelId: "kanal-a",
        subscriptionType: CHAT_TYPE,
        triggerId,
        payload: {
          chatter_user_id: `user-${triggerId}`,
          chatter_user_login: login,
          message: {
            text: messageText,
            fragments: [{ type: "text", text: messageText }, { type: "emote", text: "KEKW" }],
          },
        },
        receivedAt: "2026-09-19T12:07:41.000Z",
      }, vi.fn<typeof fetch>(), [statisticsModule]);

      await send("command", "viewer", "!hello world");
      await send("known-bot", "chat_bot_one", "hello world");
      await send("human", "fictional_viewer", "hello world");

      const object = runtime.CHANNEL.get(runtime.CHANNEL.idFromName("kanal-a")) as unknown as {
        recordChatActivity: ReturnType<typeof vi.fn>;
      };
      expect(object.recordChatActivity).toHaveBeenCalledTimes(3);
      expect(object.recordChatActivity).toHaveBeenNthCalledWith(1, "user-command", true, expect.objectContaining({
        textFragments: ["!hello world", "KEKW"],
        chatterUserId: "user-command",
        chatterUserLogin: "viewer",
        messageText: "!hello world",
      }));
      expect(object.recordChatActivity).toHaveBeenNthCalledWith(2, "user-known-bot", true, expect.objectContaining({
        textFragments: ["hello world", "KEKW"],
        chatterUserId: "user-known-bot",
        chatterUserLogin: "chat_bot_one",
        messageText: "hello world",
      }));
      expect(object.recordChatActivity).toHaveBeenNthCalledWith(3, "user-human", true, expect.objectContaining({
        textFragments: ["hello world", "KEKW"],
        chatterUserId: "user-human",
        chatterUserLogin: "fictional_viewer",
        messageText: "hello world",
      }));
    } finally {
      database.close();
    }
  });

  it("excludes bot echoes and Shared Chat messages from other broadcasters from timer activity", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      const runtime = environment(database);
      const send = async (triggerId: string, chatterId: string, sourceBroadcaster: string | undefined): Promise<void> => {
        await dispatchEventSubNotification(runtime, {
          channelId: "kanal-a",
          subscriptionType: CHAT_TYPE,
          triggerId,
          payload: {
            message: { text: "hello" },
            chatter_user_id: chatterId,
            chatter_user_login: "viewer",
            ...(sourceBroadcaster === undefined ? {} : { source_broadcaster_user_id: sourceBroadcaster }),
          },
          receivedAt: NOW,
        }, vi.fn<typeof fetch>(), []);
      };

      await send("bot-echo", "bot-1", undefined);
      await send("shared-partner", "viewer-1", "partner-channel");
      await send("shared-local", "viewer-2", "kanal-a");
      await send("regular-message", "viewer-3", undefined);

      const object = runtime.CHANNEL.get(runtime.CHANNEL.idFromName("kanal-a")) as unknown as {
        recordChatActivity: ReturnType<typeof vi.fn>;
      };
      expect(object.recordChatActivity).toHaveBeenCalledTimes(2);
      expect(object.recordChatActivity).toHaveBeenNthCalledWith(1, "viewer-2", false);
      expect(object.recordChatActivity).toHaveBeenNthCalledWith(2, "viewer-3", false);
    } finally {
      database.close();
    }
  });

  it("exposes active chatter counts and timestamps through the declaring module context", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      const observations: Array<{ count: number; seen: unknown }> = [];
      const tracker: BotModule = {
        ...silentModule("tracker"),
        needsActiveChatters: true,
        handleEvent: async (_event, context) => {
          observations.push({
            count: await context.activeChatters.count(60_000),
            seen: await context.activeChatters.seen("viewer-1"),
          });
          return { actions: [], diagnostics: [] };
        },
      };
      await activate(database, "kanal-a", tracker.id);
      const runtime = environment(database);
      const object = runtime.CHANNEL.get(runtime.CHANNEL.idFromName("kanal-a")) as unknown as {
        getActiveChatterCount: ReturnType<typeof vi.fn>;
        getActiveChatter: ReturnType<typeof vi.fn>;
      };
      object.getActiveChatterCount.mockResolvedValue(2);
      object.getActiveChatter.mockResolvedValue({
        firstSeenAt: "2026-09-19T11:00:00.000Z",
        lastSeenAt: "2026-09-19T11:59:00.000Z",
      });

      await dispatchEventSubNotification(runtime, {
        channelId: "kanal-a",
        subscriptionType: CHAT_TYPE,
        triggerId: "active-chatter-context",
        payload: { message: { text: "hello" }, chatter_user_id: "viewer-1", chatter_user_login: "viewer-a" },
        receivedAt: NOW,
      }, vi.fn<typeof fetch>(), [tracker]);

      expect(observations).toEqual([{
        count: 2,
        seen: { firstSeenAt: "2026-09-19T11:00:00.000Z", lastSeenAt: "2026-09-19T11:59:00.000Z" },
      }]);
      expect(object.getActiveChatterCount).toHaveBeenCalledWith(60_000);
      expect(object.getActiveChatter).toHaveBeenCalledWith("viewer-1");
    } finally {
      database.close();
    }
  });

  it.each([
    { source: null, forSourceOnly: true, description: "our channel with a null source" },
    { source: "kanal-a", forSourceOnly: true, description: "our channel ID" },
    { source: "partner-channel", forSourceOnly: false, description: "a partner channel" },
  ])("routes where_asked chat output for $description", async ({ source, forSourceOnly }) => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      const fetcher = sent();
      await runDispatch(database, [fakeModule("modul-a", () => ({
        actions: [{ kind: "chat", text: "Antwort", target: "where_asked" }],
        diagnostics: [],
      }))], fetcher, "kanal-a", CHAT_TYPE, {
        message: { text: "!hallo" },
        chatter_user_id: "user-1",
        chatter_user_login: "alice",
        source_broadcaster_user_id: source,
      });

      expect(bodyOf(fetcher)).toMatchObject({ for_source_only: forSourceOnly });
    } finally {
      database.close();
    }
  });

  it("drops automated chat output when the shared channel limit is occupied", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      const deliveryOutcomes: string[] = [];
      const module = fakeModule("automated-module", () => ({
        actions: [{
          kind: "chat",
          text: "Automatic response",
          automated: true,
          onDelivery: (delivery) => {
            deliveryOutcomes.push(delivery);
            return Promise.resolve();
          },
        }],
        diagnostics: [],
      }));
      await activate(database, "kanal-a", module.id);
      const baseEnvironment = environment(database);
      const claimAutomatedChatOutput = vi.fn().mockResolvedValue(false);
      const runtime = {
        ...baseEnvironment,
        CHANNEL: {
          idFromName: (channelId: string) => channelId,
          get: () => ({
            publish: vi.fn(),
            recordChatActivity: vi.fn().mockResolvedValue(0),
            claimAutomatedChatOutput,
            recordBotChatMessage: vi.fn().mockResolvedValue(undefined),
            isRecentBotChatMessage: vi.fn().mockResolvedValue(false),
            getChatActivityCount: vi.fn().mockResolvedValue(0),
          }),
        },
      } as unknown as Env;
      const fetcher = sent();

      await dispatchEventSubNotification(runtime, {
        channelId: "kanal-a",
        subscriptionType: CHAT_TYPE,
        triggerId: "automated-output-limited",
        payload: {
          message: { text: "A viewer message" },
          chatter_user_id: "viewer-1",
          chatter_user_login: "alice",
        },
        receivedAt: NOW,
      }, fetcher, [module]);

      expect(claimAutomatedChatOutput).toHaveBeenCalledOnce();
      expect(fetcher).not.toHaveBeenCalled();
      expect(deliveryOutcomes).toEqual(["not_attempted"]);
      await expect(eventLog(database)).resolves.toMatchObject([
        { module_id: module.id, code: "host.chat.skipped" },
      ]);
    } finally {
      database.close();
    }
  });

  it("delivers mandatory channel events without an activation and through a disabled legacy row", async () => {
    const database = new TestD1Database();
    try {
      await insertChannel(database, "kanal-a");
      await dispatchEventSubNotification(environment(database), {
        channelId: "kanal-a",
        subscriptionType: "stream.offline",
        triggerId: "offline-without-row",
        payload: {},
        receivedAt: NOW,
      }, sent(), [channelEventsModule]);
      await expect(eventLog(database)).resolves.toMatchObject([
        { module_id: "channel_events", code: "channel_events.stream.offline" },
      ]);

      await database.prepare(
        `INSERT INTO channel_modules (channel_id, module_id, enabled, settings)
         VALUES ('kanal-a', 'channel_events', 0, '{}')`,
      ).run();
      await dispatchEventSubNotification(environment(database), {
        channelId: "kanal-a",
        subscriptionType: "stream.online",
        triggerId: "online-disabled-row",
        payload: {},
        receivedAt: NOW,
      }, sent(), [channelEventsModule]);
      await expect(eventLog(database)).resolves.toMatchObject([
        { module_id: "channel_events", code: "channel_events.stream.offline" },
        { module_id: "channel_events", code: "channel_events.stream.online" },
      ]);
    } finally {
      database.close();
    }
  });

  it("runs modules while muted but suppresses chat, announcements, shoutouts, timeouts, and bans", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      await database.prepare(
        `INSERT INTO channel_controls (channel_id, muted, muted_until, mute_until_stream_end,
          paused, paused_until, pause_until_stream_end, updated_at)
         VALUES ('kanal-a', 1, NULL, 0, 0, NULL, 0, ?)`
      ).bind(NOW).run();
      let executions = 0;
      const module = fakeModule("modul-a", () => {
        executions += 1;
        return {
          actions: [
            { kind: "chat", text: "Antwort", replyToMessageId: "message-1" },
            { kind: "announcement", text: "Ankündigung" },
            { kind: "shoutout", targetChannelId: "target-channel" },
            { kind: "timeout", userId: "fictional-target-1", durationSeconds: 60, reason: "test" },
            { kind: "ban", userId: "fictional-target-2", reason: "test" },
          ],
          diagnostics: [{ code: "text_commands.triggered" }],
        };
      });
      const fetcher = sent();
      await runDispatch(database, [module], fetcher);

      expect(executions).toBe(1);
      expect(fetcher).not.toHaveBeenCalled();
      const rows = await eventLog(database);
      expect(rows.map((row) => `${row.module_id}:${row.code}`)).toEqual([
        "modul-a:text_commands.triggered",
        "modul-a:host.action.suppressed",
        "modul-a:host.action.suppressed",
        "modul-a:host.action.suppressed",
        "modul-a:host.action.suppressed",
        "modul-a:host.action.suppressed",
      ]);
      expect(rows.slice(1).map((row) => JSON.parse(row.detail_json) as unknown)).toEqual([
        { action: "chat", reason: "channel_muted" },
        { action: "announcement", reason: "channel_muted" },
        { action: "shoutout", reason: "channel_muted" },
        { action: "timeout", reason: "channel_muted" },
        { action: "ban", reason: "channel_muted" },
      ]);
    } finally {
      database.close();
    }
  });

  it("suppresses moderation actions for mandatory modules during a channel pause", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      await database.prepare(
        `INSERT INTO channel_controls (channel_id, muted, mute_until_stream_end, paused, pause_until_stream_end, updated_at)
         VALUES ('kanal-a', 0, 0, 1, 0, ?)`
      ).bind(NOW).run();
      const module = {
        ...fakeModule("mandatory-test", () => ({
          actions: [{ kind: "timeout", userId: "fictional-target-3", durationSeconds: 30, reason: "test" }],
          diagnostics: [],
        })),
        mandatory: true,
      };
      const fetcher = sent();
      await runDispatch(database, [module], fetcher);

      expect(fetcher).not.toHaveBeenCalled();
      await expect(eventLog(database)).resolves.toMatchObject([
        { module_id: "mandatory-test", code: "host.action.suppressed", detail_json: '{"action":"timeout","reason":"channel_paused"}' },
      ]);
    } finally {
      database.close();
    }
  });

  it("rechecks channel controls after a module handler pauses before returning a timeout", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      await database.prepare(
        `INSERT INTO bot_channel_status (channel_id, is_moderator, checked_at, reason)
         VALUES ('kanal-a', 1, ?, NULL)`,
      ).bind(NOW).run();
      let releaseHandler!: (result: ModuleResult) => void;
      let markHandlerStarted!: () => void;
      const handlerStarted = new Promise<void>((resolve) => { markHandlerStarted = resolve; });
      const module = fakeModule("pending-moderation-test", () => {
        markHandlerStarted();
        return new Promise<ModuleResult>((resolve) => { releaseHandler = resolve; });
      });
      const fetcher = vi.fn<typeof fetch>();
      const dispatch = runDispatch(database, [module], fetcher);

      await handlerStarted;
      await database.prepare(
        `INSERT INTO channel_controls (channel_id, paused, updated_at) VALUES ('kanal-a', 1, ?)`,
      ).bind(NOW).run();
      releaseHandler({
        actions: [{ kind: "timeout", userId: "fictional-target-pending", durationSeconds: 30, reason: "test" }],
        diagnostics: [],
      });
      await dispatch;

      expect(fetcher).not.toHaveBeenCalled();
      await expect(eventLog(database)).resolves.toMatchObject([
        { module_id: "pending-moderation-test", code: "host.action.suppressed", detail_json: '{"action":"timeout","reason":"channel_paused"}' },
      ]);
    } finally {
      database.close();
    }
  });

  it("sends exactly one moderation follow-up after a certain Helix outcome", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      await database.prepare(
        `INSERT INTO bot_channel_status (channel_id, is_moderator, checked_at, reason)
         VALUES ('kanal-a', 1, ?, NULL)`,
      ).bind(NOW).run();
      const module = fakeModule("moderation-test", () => ({
        actions: [{
          kind: "timeout",
          userId: "fictional-target-4",
          durationSeconds: 30,
          reason: "test",
          onSuccess: { kind: "chat", text: "Timeout applied" },
          onFailure: { kind: "chat", text: "Timeout failed" },
        }],
        diagnostics: [],
      }));
      const fetcher = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(JSON.stringify({ data: [] }), { status: 200 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ is_sent: true, message_id: "chat-result" }] }), { status: 200 }));
      await runDispatch(database, [module], fetcher);

      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(requestBodyOf(fetcher.mock.calls[1]?.[1]?.body)).toMatchObject({ message: "Timeout applied" });
      await expect(eventLog(database)).resolves.toMatchObject([
        { module_id: "moderation-test", code: "host.timeout.applied" },
        { module_id: "moderation-test", code: "host.chat.sent" },
      ]);
    } finally {
      database.close();
    }
  });

  it("rechecks mute before sending a moderation follow-up after Helix resolves", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      await database.prepare(
        `INSERT INTO bot_channel_status (channel_id, is_moderator, checked_at, reason)
         VALUES ('kanal-a', 1, ?, NULL)`,
      ).bind(NOW).run();
      const module = fakeModule("moderation-follow-up-mute-test", () => ({
        actions: [{
          kind: "timeout",
          userId: "fictional-target-muted-after-helix",
          durationSeconds: 30,
          reason: "test",
          onSuccess: { kind: "chat", text: "Timeout applied" },
          onFailure: { kind: "chat", text: "Timeout failed" },
        }],
        diagnostics: [],
      }));
      let markHelixStarted!: () => void;
      const helixStarted = new Promise<void>((resolve) => { markHelixStarted = resolve; });
      let releaseHelix!: (response: Response) => void;
      const helixResponse = new Promise<Response>((resolve) => { releaseHelix = resolve; });
      const fetcher = vi.fn<typeof fetch>().mockImplementationOnce(() => {
        markHelixStarted();
        return helixResponse;
      });
      const dispatch = runDispatch(database, [module], fetcher);

      await helixStarted;
      await database.prepare(
        `INSERT INTO channel_controls (channel_id, muted, updated_at) VALUES ('kanal-a', 1, ?)
         ON CONFLICT(channel_id) DO UPDATE SET muted = 1, updated_at = excluded.updated_at`,
      ).bind(NOW).run();
      releaseHelix(new Response(JSON.stringify({ data: [] }), { status: 200 }));
      await dispatch;

      expect(fetcher).toHaveBeenCalledTimes(1);
      await expect(eventLog(database)).resolves.toMatchObject([
        { module_id: "moderation-follow-up-mute-test", code: "host.timeout.applied" },
        {
          module_id: "moderation-follow-up-mute-test",
          code: "host.action.suppressed",
          detail_json: '{"action":"chat","reason":"channel_muted"}',
        },
      ]);
    } finally {
      database.close();
    }
  });

  it.each(["mute", "pause"] as const)("rechecks %s before an announcement moderation follow-up", async (control) => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      await database.prepare(
        `INSERT INTO bot_channel_status (channel_id, is_moderator, checked_at, reason)
         VALUES ('kanal-a', 1, ?, NULL)`,
      ).bind(NOW).run();
      const module = fakeModule(`moderation-follow-up-${control}-announcement-test`, () => ({
        actions: [{
          kind: "timeout",
          userId: `fictional-target-${control}-announcement`,
          durationSeconds: 30,
          reason: "test",
          onSuccess: { kind: "announcement", text: "Timeout applied" },
        }],
        diagnostics: [],
      }));
      let markHelixStarted!: () => void;
      const helixStarted = new Promise<void>((resolve) => { markHelixStarted = resolve; });
      let releaseHelix!: (response: Response) => void;
      const helixResponse = new Promise<Response>((resolve) => { releaseHelix = resolve; });
      const fetcher = vi.fn<typeof fetch>().mockImplementationOnce(() => {
        markHelixStarted();
        return helixResponse;
      });
      const dispatch = runDispatch(database, [module], fetcher);

      await helixStarted;
      const muted = control === "mute" ? 1 : 0;
      const paused = control === "pause" ? 1 : 0;
      await database.prepare(
        `INSERT INTO channel_controls (channel_id, muted, paused, updated_at) VALUES ('kanal-a', ?, ?, ?)
         ON CONFLICT(channel_id) DO UPDATE SET muted = excluded.muted, paused = excluded.paused, updated_at = excluded.updated_at`,
      ).bind(muted, paused, NOW).run();
      releaseHelix(new Response(null, { status: 204 }));
      await dispatch;

      expect(fetcher).toHaveBeenCalledTimes(1);
      await expect(eventLog(database)).resolves.toMatchObject([
        { code: "host.timeout.applied" },
        {
          code: "host.action.suppressed",
          detail_json: JSON.stringify({ action: "announcement", reason: control === "mute" ? "channel_muted" : "channel_paused" }),
        },
      ]);
    } finally {
      database.close();
    }
  });

  it("does not send either follow-up after an ambiguous moderation outcome", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      await database.prepare(
        `INSERT INTO bot_channel_status (channel_id, is_moderator, checked_at, reason)
         VALUES ('kanal-a', 1, ?, NULL)`,
      ).bind(NOW).run();
      const module = fakeModule("ambiguous-moderation-test", () => ({
        actions: [{
          kind: "timeout",
          userId: "fictional-target-5",
          durationSeconds: 30,
          reason: "test",
          onSuccess: { kind: "chat", text: "Timeout applied" },
          onFailure: { kind: "chat", text: "Timeout failed" },
        }],
        diagnostics: [],
      }));
      const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("network unavailable"));
      await runDispatch(database, [module], fetcher);

      expect(fetcher).toHaveBeenCalledTimes(1);
      await expect(eventLog(database)).resolves.toMatchObject([
        { module_id: "ambiguous-moderation-test", code: "host.timeout.ambiguous" },
      ]);
    } finally {
      database.close();
    }
  });

  it("keeps channel_events logging on stream.offline while the ending session's pause remains stored", async () => {
    const database = new TestD1Database();
    try {
      await insertChannel(database, "kanal-a");
      await database.prepare(
        `INSERT INTO channel_stream_state (channel_id, state, changed_at, source, started_at, checked_at, eventsub_changed_at)
         VALUES ('kanal-a', 'online', ?, 'eventsub', ?, ?, ?)`
      ).bind("2026-09-19T11:00:00.000Z", "2026-09-19T10:00:00.000Z", "2026-09-19T11:00:00.000Z", "2026-09-19T11:00:00.000Z").run();
      await database.prepare(
        `UPDATE channel_stream_state
            SET started_at_seconds = CAST(strftime('%s', started_at) AS INTEGER),
                started_at_fraction = '',
                eventsub_changed_at_seconds = CAST(strftime('%s', eventsub_changed_at) AS INTEGER),
                eventsub_changed_at_fraction = ''
          WHERE channel_id = 'kanal-a'`,
      ).run();
      await database.prepare(
        `INSERT INTO channel_controls (channel_id, muted, muted_until, mute_until_stream_end,
          mute_stream_started_at, paused, paused_until, pause_until_stream_end, pause_stream_started_at, updated_at)
         VALUES ('kanal-a', 1, NULL, 1, '2026-09-19T10:00:00.000Z', 1, NULL, 1, '2026-09-19T10:00:00.000Z', ?)`
      ).bind(NOW).run();
      await database.prepare(
        "INSERT INTO channel_modules (channel_id, module_id, enabled, settings) VALUES ('kanal-a', 'channel_events', 1, '{}')",
      ).run();

      let regularExecutions = 0;
      const regular = fakeModule("regular", () => {
        regularExecutions += 1;
        return { actions: [], diagnostics: [] };
      }, ["stream.offline"]);
      await activate(database, "kanal-a", "regular");
      await dispatchEventSubNotification(environment(database), {
        channelId: "kanal-a",
        subscriptionType: "stream.offline",
        triggerId: "offline-1",
        payload: {},
        receivedAt: NOW,
      }, sent(), [channelEventsModule, regular]);

      expect(regularExecutions).toBe(0);
      await expect(eventLog(database)).resolves.toMatchObject([
        { module_id: "channel_events", code: "channel_events.stream.offline" },
      ]);
      await expect(database.prepare(
        "SELECT muted, mute_until_stream_end, mute_stream_started_at, paused, pause_until_stream_end, pause_stream_started_at FROM channel_controls WHERE channel_id = 'kanal-a'",
      ).first()).resolves.toEqual({
        muted: 1, mute_until_stream_end: 1, mute_stream_started_at: "2026-09-19T10:00:00.000Z",
        paused: 1, pause_until_stream_end: 1, pause_stream_started_at: "2026-09-19T10:00:00.000Z",
      });
      await expect(readDispatchChannelState(database as unknown as D1Database, "kanal-a", NOW)).resolves.toMatchObject({
        controls: { mute: { active: false }, pause: { active: false } },
      });
    } finally {
      database.close();
    }
  });

  it("does not let an older offline handler overwrite a newer stream control", async () => {
    const database = new TestD1Database();
    try {
      await insertChannel(database, "kanal-a");
      await insertLoginIdentityAndSession(database, "operator-1");
      await insertMember(database, "kanal-a", "operator-1", "operator");
      const db = database as unknown as D1Database;
      const environmentValue = environment(database);
      const dispatchStream = (subscriptionType: "stream.online" | "stream.offline", receivedAt: string, startedAt?: string) =>
        dispatchEventSubNotification(environmentValue, {
          channelId: "kanal-a",
          subscriptionType,
          triggerId: `${subscriptionType}-${receivedAt}`,
          payload: startedAt === undefined ? {} : { started_at: startedAt },
          receivedAt,
        }, sent(), [channelEventsModule]);

      const firstStartedAt = "2026-09-19T10:00:00.000Z";
      await dispatchStream("stream.online", "2026-09-19T10:00:01.000Z", firstStartedAt);
      await setChannelControl(db, { userId: "operator-1", sessionId: "session-operator-1" }, "kanal-a", "pause", "until_stream_end", "2026-09-19T10:01:00.000Z");

      let signalEntered: () => void = () => {};
      let releaseHandler: () => void = () => {};
      const enteredHandler = new Promise<void>((resolve) => { signalEntered = resolve; });
      const handlerGate = new Promise<void>((resolve) => { releaseHandler = resolve; });
      const delayedOfflineModule: BotModule = {
        ...fakeModule("delayed-offline", async () => {
          signalEntered();
          await handlerGate;
          return { actions: [], diagnostics: [] };
        }, ["stream.offline"]),
        mandatory: true,
      };
      const olderOffline = dispatchEventSubNotification(environmentValue, {
        channelId: "kanal-a",
        subscriptionType: "stream.offline",
        triggerId: "offline-old-session",
        payload: {},
        receivedAt: "2026-09-19T10:05:00.000Z",
      }, sent(), [delayedOfflineModule, channelEventsModule]);
      await enteredHandler;

      const secondStartedAt = "2026-09-19T10:10:00.000Z";
      await dispatchStream("stream.online", "2026-09-19T10:10:01.000Z", secondStartedAt);
      await setChannelControl(db, { userId: "operator-1", sessionId: "session-operator-1" }, "kanal-a", "pause", "until_stream_end", "2026-09-19T10:10:02.000Z");
      releaseHandler();
      await olderOffline;

      await expect(database.prepare(
        "SELECT state, started_at FROM channel_stream_state WHERE channel_id = 'kanal-a'",
      ).first()).resolves.toEqual({ state: "online", started_at: secondStartedAt });
      await expect(database.prepare(
        "SELECT paused, pause_until_stream_end, pause_stream_started_at FROM channel_controls WHERE channel_id = 'kanal-a'",
      ).first()).resolves.toEqual({ paused: 1, pause_until_stream_end: 1, pause_stream_started_at: secondStartedAt });
      await expect(readDispatchChannelState(db, "kanal-a", "2026-09-19T10:10:03.000Z")).resolves.toMatchObject({
        controls: { pause: { active: true, mode: "until_stream_end" } },
      });
    } finally {
      database.close();
    }
  });

  it("sends a module's chat message and logs the success", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      const fetcher = sent();
      await runDispatch(database, [fakeModule("modul-a", () => ({
        actions: [{ kind: "chat", text: "hallo", replyToMessageId: "nachricht-0" }],
        diagnostics: [{ code: "modul.geantwortet" }],
      }))], fetcher);

      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(bodyOf(fetcher)).toMatchObject({
        broadcaster_id: "kanal-a",
        sender_id: "bot-1",
        message: "hallo",
        reply_parent_message_id: "nachricht-0",
      });
      const rows = await eventLog(database);
      expect(rows.map((row) => row.code)).toEqual(["modul.geantwortet", "host.chat.sent"]);
      expect(JSON.parse(rows[1]?.detail_json ?? "{}" )).toEqual({ messageId: "nachricht-1", text: "hallo" });
    } finally {
      database.close();
    }
  });

  it("treats a dropped message as a failure despite HTTP 200", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      // Twitch responds to an AutoMod rejection with 200 and is_sent: false.
      const fetcher = chatResponse({
        data: [{ is_sent: false, drop_reason: { code: "automod_held", message: "gehalten" } }],
      });
      await runDispatch(database, [fakeModule("modul-a", () => ({
        actions: [{ kind: "chat", text: "hallo" }],
        diagnostics: [],
      }))], fetcher);

      const rows = await eventLog(database);
      expect(rows.map((row) => row.code)).toEqual(["host.chat.failed"]);
      expect(JSON.parse(rows[0]?.detail_json ?? "{}")).toMatchObject({ reason: "automod_held", text: "hallo" });
    } finally {
      database.close();
    }
  });

  it("preserves the order of actions", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      const fetcher = sent();
      await runDispatch(database, [fakeModule("modul-a", () => ({
        actions: [
          { kind: "chat", text: "erste" },
          { kind: "chat", text: "zweite" },
        ],
        diagnostics: [],
      }))], fetcher);

      const texts = fetcher.mock.calls.map((_call, index) => bodyOf(fetcher, index).message);
      expect(texts).toEqual(["erste", "zweite"]);
    } finally {
      database.close();
    }
  });

  it("doesn't let a throwing module take the others down with it", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      const fetcher = sent();
      await runDispatch(database, [
        fakeModule("modul-kaputt", () => { throw new Error("kaputt"); }),
        fakeModule("modul-heil", () => ({ actions: [{ kind: "chat", text: "trotzdem" }], diagnostics: [] })),
      ], fetcher);

      expect(fetcher).toHaveBeenCalledTimes(1);
      const rows = await eventLog(database);
      expect(rows.map((row) => `${row.module_id}:${row.code}`)).toEqual([
        "modul-kaputt:host.module.error",
        "modul-heil:host.chat.sent",
      ]);
    } finally {
      database.close();
    }
  });

  it("routes an overlay action to overlays that contain its module element", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      const fetcher = sent();
      await database.prepare(
        `INSERT INTO overlays (overlay_id, channel_id, name, created_at, updated_at)
         VALUES ('overlay-a', 'kanal-a', 'Gameplay', ?, ?)`,
      ).bind(NOW, NOW).run();
      await database.prepare(
        `INSERT INTO overlay_elements (element_id, channel_id, overlay_id, kind, label, variable_name, text, config_json)
         VALUES ('element-a', 'kanal-a', 'overlay-a', 'ads.countdown', 'Werbung', NULL, '', '{}')`,
      ).run();
      await activate(database, "kanal-a", "ads");
      const publish = vi.fn();
      await dispatchEventSubNotification({ ...environment(database, publish) }, {
        channelId: "kanal-a",
        subscriptionType: CHAT_TYPE,
        triggerId: "overlay-action-trigger",
        payload: { message: { text: "!hallo" }, chatter_user_id: "user-1", chatter_user_login: "alice" },
        receivedAt: NOW,
      }, fetcher, [fakeModule("ads", () => ({
        actions: [{ kind: "overlay", type: "konfetti", elementKind: "ads.countdown", payload: {} }],
        diagnostics: [],
      }))]);

      expect(fetcher).not.toHaveBeenCalled();
      expect(publish.mock.calls).toHaveLength(1);
      expect(publish.mock.calls[0]?.[0]).toMatchObject([{
        type: "modul.ads.konfetti",
        payload: {},
        overlayIds: ["overlay-a"],
      }]);
    } finally {
      database.close();
    }
  });

  it("sends exclusively to the event's channel", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      await insertChannel(database, "kanal-b");
      const fetcher = sent();
      await runDispatch(database, [fakeModule("modul-a", () => ({
        // The module only describes text; it can't specify a target channel at
        // all. The host takes it from the verified event.
        actions: [{ kind: "chat", text: "hallo" }],
        diagnostics: [],
      }))], fetcher, "kanal-b");

      expect(bodyOf(fetcher).broadcaster_id).toBe("kanal-b");
    } finally {
      database.close();
    }
  });

  it("passes the module the actor together with the resolved channel role", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      await insertMember(database, "kanal-a", "user-1", "operator");
      let actor: ModuleEvent["actor"] = null;
      await runDispatch(database, [fakeModule("modul-a", (event) => {
        actor = event.actor;
        return { actions: [], diagnostics: [] };
      })], sent());

      expect(actor).toEqual({ userId: "user-1", login: "alice", role: "operator" });
    } finally {
      database.close();
    }
  });

  it("forwards chat status separately from the panel role and clears it when there's no chat context", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      await insertMember(database, "kanal-a", "user-1", "operator");
      const statuses: Array<{ role: ModuleEvent["actor"]; chatStatus: ModuleEvent["chatStatus"] }> = [];
      const chatModule = fakeModule("chat-modul", (event) => {
        statuses.push({ role: event.actor, chatStatus: event.chatStatus });
        return { actions: [], diagnostics: [] };
      });
      const raidModule = fakeModule("raid-modul", (event) => {
        statuses.push({ role: event.actor, chatStatus: event.chatStatus });
        return { actions: [], diagnostics: [] };
      }, ["channel.raid"]);

      await runDispatch(database, [chatModule], sent());
      await runDispatch(database, [raidModule], sent(), "kanal-a", "channel.raid");

      expect(statuses).toEqual([
        { role: { userId: "user-1", login: "alice", role: "operator" }, chatStatus: ["viewer"] },
        { role: { userId: "user-1", login: "alice", role: "operator" }, chatStatus: null },
      ]);
    } finally {
      database.close();
    }
  });

  it("reports VIP and subscriber together from the chat badges", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      let chatStatus: ModuleEvent["chatStatus"] = null;
      const chatModule = fakeModule("chat-modul", (event) => {
        chatStatus = event.chatStatus;
        return { actions: [], diagnostics: [] };
      });

      await runDispatch(
        database,
        [chatModule],
        sent(),
        "kanal-a",
        CHAT_TYPE,
        {
          message: { text: "!hallo" },
          chatter_user_id: "user-1",
          chatter_user_login: "alice",
          badges: [{ set_id: "vip" }, { set_id: "subscriber" }],
        },
      );

      expect(chatStatus).toEqual(["vip", "subscriber"]);
    } finally {
      database.close();
    }
  });

  it("logs an activation the registry doesn't know", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      await database.prepare(
        "INSERT INTO channel_modules (channel_id, module_id, enabled, settings) VALUES (?, ?, 1, '{}')",
      ).bind("kanal-a", "verschwunden").run();
      await runDispatch(database, [], sent());

      const rows = await eventLog(database);
      expect(rows.map((row) => row.code)).toEqual(["host.module.unknown"]);
    } finally {
      database.close();
    }
  });

  it("publishes exactly one feed notice per trigger", async () => {
    const database = new TestD1Database();
    try {
      await insertChannel(database, "kanal-a");
      const publish = vi.fn().mockResolvedValue(undefined);
      const namespace = {
        idFromName: vi.fn((name: string) => ({ name })),
        get: vi.fn(() => ({ publish })),
      } as unknown as Env["CHANNEL"];
      const env = { ...environment(database), CHANNEL: namespace };
      const moduleA = fakeModule("modul-a", () => ({
        actions: [],
        diagnostics: [{ code: "modul.eins" }],
      }));
      const moduleB = fakeModule("modul-b", () => ({
        actions: [],
        diagnostics: [{ code: "modul.zwei" }],
      }));
      await activate(database, "kanal-a", "modul-a");
      await activate(database, "kanal-a", "modul-b");

      await dispatchEventSubNotification(
        env,
        {
          channelId: "kanal-a",
          subscriptionType: CHAT_TYPE,
          triggerId: "ausloeser-1",
          payload: {},
          receivedAt: NOW,
        },
        fetch,
        [moduleA, moduleB],
      );

      expect(publish).toHaveBeenCalledTimes(1);
      const [messages] = publish.mock.calls[0] as [[{ payload: { entries: unknown[] } }], string];
      const [message] = messages;
      expect(message.payload.entries).toHaveLength(2);
    } finally {
      database.close();
    }
  });

  it("stores stream.offline and ignores an older stream.online delivery", async () => {
    const database = new TestD1Database();
    try {
      await insertChannel(database, "kanal-a");
      const environmentValue = environment(database);
      const dispatch = (subscriptionType: "stream.online" | "stream.offline", receivedAt: string) =>
        dispatchEventSubNotification(environmentValue, {
          channelId: "kanal-a",
          subscriptionType,
          triggerId: `${subscriptionType}-${receivedAt}`,
          payload: {},
          receivedAt,
        }, sent(), []);

      await dispatch("stream.offline", "2026-09-19T12:01:00.000Z");
      await dispatch("stream.online", "2026-09-19T12:00:00.000Z");

      await expect(database.prepare(
        "SELECT state, changed_at, source FROM channel_stream_state WHERE channel_id = 'kanal-a'",
      ).first()).resolves.toEqual({
        state: "offline", changed_at: "2026-09-19T12:01:00.000Z", source: "eventsub",
      });
    } finally {
      database.close();
    }
  });

  it("stores the event's real stream start on stream.online and clears it again on stream.offline (#178)", async () => {
    const database = new TestD1Database();
    try {
      await insertChannel(database, "kanal-a");
      const environmentValue = environment(database);

      await dispatchEventSubNotification(environmentValue, {
        channelId: "kanal-a",
        subscriptionType: "stream.online",
        triggerId: "online-1",
        payload: { id: "stream-1", started_at: "2026-09-19T11:55:00.000Z" },
        receivedAt: "2026-09-19T12:00:00.000Z",
      }, sent(), []);

      await expect(database.prepare(
        "SELECT state, started_at FROM channel_stream_state WHERE channel_id = 'kanal-a'",
      ).first()).resolves.toEqual({ state: "online", started_at: "2026-09-19T11:55:00.000Z" });

      await dispatchEventSubNotification(environmentValue, {
        channelId: "kanal-a",
        subscriptionType: "stream.offline",
        triggerId: "offline-1",
        payload: {},
        receivedAt: "2026-09-19T12:05:00.000Z",
      }, sent(), []);

      const object = environmentValue.CHANNEL.get(environmentValue.CHANNEL.idFromName("kanal-a"));
      expect(object.clearActiveChatters).toHaveBeenCalledTimes(1);
      expect(object.clearActiveChatters).toHaveBeenCalledWith();

      await expect(database.prepare(
        "SELECT state, started_at FROM channel_stream_state WHERE channel_id = 'kanal-a'",
      ).first()).resolves.toEqual({ state: "offline", started_at: null });
    } finally {
      database.close();
    }
  });

  it("passes the captured session to BELABOX when an offline transition is accepted", async () => {
    const database = new TestD1Database();
    try {
      const channelId = "kanal-a";
      const startedAt = "2026-09-19T11:55:00.000Z";
      const endedAt = "2026-09-19T12:05:00.000Z";
      await insertChannel(database, channelId);
      await database.prepare(
        "INSERT INTO channel_modules (channel_id, module_id, enabled, settings) VALUES (?, 'belabox', 1, ?)",
      ).bind(channelId, JSON.stringify(BELABOX_DEFAULT_SETTINGS)).run();
      await writeEventSubStreamState(
        database as unknown as D1Database,
        channelId,
        "online",
        startedAt,
        startedAt,
        "captured-stream",
      );
      await database.prepare(
        `INSERT INTO belabox_streams (channel_id, stream_id, started_at, samples, bitrate_avg)
         VALUES (?, 'captured-stream', ?, 1, 3200)`,
      ).bind(channelId, startedAt).run();

      const environmentValue = environment(database);
      await dispatchEventSubNotification(environmentValue, {
        channelId,
        subscriptionType: "stream.offline",
        triggerId: "offline-captured-stream",
        payload: {},
        receivedAt: endedAt,
        eventSubTimestamp: endedAt,
      }, sent(), [belaboxModule]);

      await expect(database.prepare(
        "SELECT ended_at FROM belabox_streams WHERE channel_id = ? AND stream_id = 'captured-stream'",
      ).bind(channelId).first<{ ended_at: string | null }>()).resolves.toEqual({ ended_at: null });
    } finally {
      database.close();
    }
  });

  it("reconciles a delayed online event after Helix offline and binds the pending pause to the next stream", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      await database.prepare(
        `INSERT INTO channel_stream_state
          (channel_id, state, changed_at, source, started_at, checked_at)
         VALUES ('kanal-a', 'offline', '2026-09-19T10:00:00.000Z', 'helix', NULL,
                 '2026-09-19T10:00:00.000Z')`,
      ).run();
      await database.prepare(
        `INSERT INTO channel_controls
          (channel_id, paused, pause_until_stream_end, updated_at)
         VALUES ('kanal-a', 1, 1, '2026-09-19T10:01:00.000Z')`,
      ).run();
      const helixOffline = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(JSON.stringify({ data: [] }), { status: 200 }),
      );

      await dispatchEventSubNotification(environment(database), {
        channelId: "kanal-a",
        subscriptionType: "stream.online",
        triggerId: "delayed-online",
        payload: { id: "ended-stream", started_at: "2026-09-19T09:55:00.000Z" },
        eventSubTimestamp: "2026-09-19T09:55:00.000Z",
        receivedAt: "2026-09-19T10:02:00.000Z",
      }, helixOffline, []);

      expect(helixOffline).toHaveBeenCalledTimes(1);
      await expect(database.prepare(
        `SELECT state, source, changed_at, stream_id
           FROM channel_stream_state WHERE channel_id = 'kanal-a'`,
      ).first()).resolves.toEqual({
        state: "offline", source: "helix", changed_at: "2026-09-19T10:02:00.000Z", stream_id: null,
      });
      await expect(readChannelControls(database as unknown as D1Database, "kanal-a", "2026-09-19T10:02:01.000Z"))
        .resolves.toMatchObject({ pause: { active: false, pending: true } });
      await expect(database.prepare(
        "SELECT pause_stream_id, pause_stream_started_at FROM channel_controls WHERE channel_id = 'kanal-a'",
      ).first()).resolves.toEqual({ pause_stream_id: null, pause_stream_started_at: null });

      await dispatchEventSubNotification(environment(database), {
        channelId: "kanal-a",
        subscriptionType: "stream.online",
        triggerId: "next-online",
        payload: { id: "real-next-stream", started_at: "2026-09-19T10:03:00.000Z" },
        eventSubTimestamp: "2026-09-19T10:03:01.000Z",
        receivedAt: "2026-09-19T10:03:01.000Z",
      }, helixOffline, []);

      await expect(database.prepare(
        `SELECT state, stream_id, started_at
           FROM channel_stream_state WHERE channel_id = 'kanal-a'`,
      ).first()).resolves.toEqual({
        state: "online", stream_id: "real-next-stream", started_at: "2026-09-19T10:03:00.000Z",
      });
      await expect(database.prepare(
        "SELECT pause_stream_id, pause_stream_started_at FROM channel_controls WHERE channel_id = 'kanal-a'",
      ).first()).resolves.toEqual({
        pause_stream_id: "real-next-stream", pause_stream_started_at: "2026-09-19T10:03:00.000Z",
      });
      await expect(readDispatchChannelState(database as unknown as D1Database, "kanal-a", "2026-09-19T10:03:02.000Z"))
        .resolves.toMatchObject({ controls: { pause: { active: true, mode: "until_stream_end" } } });
    } finally {
      database.close();
    }
  });

  it("uses Helix to reconcile an offline event when the current live start is unknown", async () => {
    const database = new TestD1Database();
    try {
      await insertChannel(database, "kanal-a");
      await insertAppAccessToken(
        database,
        await encryptJson({ token: "app-token" }, parseKeyRing(keyRing)),
        "2099-09-21T00:00:00.000Z",
        NOW,
        NOW,
      );
      await database.prepare(
        `INSERT INTO channel_stream_state
          (channel_id, state, changed_at, source, started_at, checked_at)
         VALUES ('kanal-a', 'online', ?, 'helix', NULL, ?)`,
      ).bind(NOW, NOW).run();
      const startedAt = "2026-09-19T11:55:00.000Z";
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(JSON.stringify({ data: [{ id: "live-1", started_at: startedAt }] }), { status: 200 }),
      );

      await dispatchEventSubNotification(environment(database), {
        channelId: "kanal-a",
        subscriptionType: "stream.offline",
        triggerId: "offline-ambiguous",
        payload: {},
        eventSubTimestamp: NOW,
        receivedAt: "2026-09-19T12:00:02.000Z",
      }, fetcher, []);

      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(requestedUrl(fetcher.mock.calls[0]?.[0])).toContain("/helix/streams?");
      await expect(database.prepare(
        "SELECT state, started_at FROM channel_stream_state WHERE channel_id = 'kanal-a'",
      ).first()).resolves.toEqual({ state: "online", started_at: startedAt });
    } finally {
      database.close();
    }
  });

  it("resets variables when EventSub arrives after a Helix online refresh", async () => {
    const database = new TestD1Database();
    try {
      await insertChannel(database, "kanal-a");
      await database.prepare(
        `INSERT INTO channel_variables
          (channel_id, name, value, reset_on_stream_start, created_at, updated_at)
         VALUES ('kanal-a', 'score', 42, 1, ?, ?), ('kanal-a', 'kept', 7, 0, ?, ?)`,
      ).bind(NOW, NOW, NOW, NOW).run();
      await database.prepare(
        `INSERT INTO channel_stream_state (channel_id, state, changed_at, source, started_at)
         VALUES ('kanal-a', 'online', '2026-09-19T12:00:01.000Z', 'helix', '2026-09-19T11:55:00.000Z')`,
      ).run();

      await dispatchEventSubNotification(environment(database), {
        channelId: "kanal-a", subscriptionType: "stream.online", triggerId: "online-late",
        payload: { started_at: "2026-09-19T11:55:00.000Z" }, receivedAt: NOW, eventSubTimestamp: NOW,
      }, sent(), []);

      await expect(database.prepare("SELECT name, value FROM channel_variables ORDER BY name").all())
        .resolves.toMatchObject({ results: [{ name: "kept", value: 7 }, { name: "score", value: 0 }] });
      await expect(database.prepare("SELECT state, source FROM channel_stream_state WHERE channel_id = 'kanal-a'").first())
        .resolves.toEqual({ state: "online", source: "eventsub" });
      await expect(database.prepare("SELECT started_at FROM channel_variable_stream_resets WHERE channel_id = 'kanal-a'").first())
        .resolves.toEqual({ started_at: "2026-09-19T11:55:00.000Z" });
    } finally {
      database.close();
    }
  });

  it("resets a stream session once across duplicate stream.online deliveries", async () => {
    const database = new TestD1Database();
    try {
      await insertChannel(database, "kanal-a");
      await database.prepare(
        `INSERT INTO channel_variables (channel_id, name, value, reset_on_stream_start, created_at, updated_at)
         VALUES ('kanal-a', 'score', 42, 1, ?, ?), ('kanal-a', 'zero', 0, 1, ?, ?)`,
      ).bind(NOW, NOW, NOW, NOW).run();
      await database.prepare(
        `INSERT INTO overlays (overlay_id, channel_id, name, created_at, updated_at)
         VALUES ('overlay-a', 'kanal-a', 'Gameplay', ?, ?)`,
      ).bind(NOW, NOW).run();
      await database.prepare(
        `INSERT INTO overlay_elements (element_id, channel_id, overlay_id, kind, variable_name)
         VALUES ('element-a', 'kanal-a', 'overlay-a', 'variable', 'score')`,
      ).run();
      const publish = vi.fn();
      const env = environment(database, publish);
      const dispatchOnline = (startedAt: string, receivedAt: string, triggerId: string) => dispatchEventSubNotification(env, {
        channelId: "kanal-a", subscriptionType: "stream.online", triggerId,
        payload: { started_at: startedAt }, receivedAt,
      }, sent(), []);

      await dispatchOnline("2026-09-19T11:55:00.000Z", NOW, "online-first");
      await database.prepare("UPDATE channel_variables SET value = 9 WHERE channel_id = 'kanal-a' AND name = 'score'").run();
      await dispatchOnline("2026-09-19T11:55:00.000Z", "2026-09-19T12:00:02.000Z", "online-duplicate");
      await dispatchOnline("2026-09-19T11:54:00.000Z", "2026-09-19T12:00:03.000Z", "online-late-old-session");

      expect(publish).toHaveBeenCalledTimes(1);
      expect(publish.mock.calls[0]?.[0]).toMatchObject([
        { type: "stream.state.changed", payload: { state: "online", startedAt: "2026-09-19T11:55:00.000Z" } },
        { type: "variables.changed", payload: {
          set: [{ name: "score", value: 0 }], removed: [], overlayIdsByVariable: { score: ["overlay-a"] },
        } },
      ]);

      await expect(database.prepare("SELECT value FROM channel_variables WHERE name = 'score'").first())
        .resolves.toEqual({ value: 9 });
      await expect(database.prepare("SELECT value FROM channel_variables WHERE name = 'zero'").first())
        .resolves.toEqual({ value: 0 });
      await expect(database.prepare("SELECT started_at FROM channel_variable_stream_resets WHERE channel_id = 'kanal-a'").first())
        .resolves.toEqual({ started_at: "2026-09-19T11:55:00.000Z" });
    } finally {
      database.close();
    }
  });

  it("reloads declared module overlays when the stream transitions online and offline", async () => {
    const database = new TestD1Database();
    try {
      await insertChannel(database, "kanal-a");
      await database.prepare(
        `INSERT INTO channel_modules (channel_id, module_id, enabled, settings)
         VALUES ('kanal-a', 'belabox', 1, '{"mode":"interval","intervalSeconds":15}')`,
      ).run();
      await database.prepare(
        `INSERT INTO overlays (overlay_id, channel_id, name, created_at, updated_at)
         VALUES ('overlay-bela', 'kanal-a', 'BELABOX', ?, ?)`,
      ).bind(NOW, NOW).run();
      await database.prepare(
        `INSERT INTO overlay_elements (element_id, channel_id, overlay_id, kind)
         VALUES ('element-bela', 'kanal-a', 'overlay-bela', 'belabox.status')`,
      ).run();
      const publish = vi.fn();
      const env = environment(database, publish);

      await dispatchEventSubNotification(env, {
        channelId: "kanal-a", subscriptionType: "stream.online", triggerId: "stream-online",
        payload: { id: "stream-321", started_at: "2026-09-19T11:55:00.000Z" },
        receivedAt: NOW, eventSubTimestamp: NOW,
      }, sent(), []);
      await dispatchEventSubNotification(env, {
        channelId: "kanal-a", subscriptionType: "stream.offline", triggerId: "stream-offline",
        payload: {}, receivedAt: "2026-09-19T12:01:00.000Z", eventSubTimestamp: "2026-09-19T12:01:00.000Z",
      }, sent(), []);

      expect(publish).toHaveBeenCalledTimes(2);
      for (const [messages] of publish.mock.calls) {
        expect(messages).toEqual(expect.arrayContaining([
          expect.objectContaining({ type: "stream.state.changed" }),
          expect.objectContaining({
            type: "modul.belabox.state_changed",
            payload: { reason: "stream.state.changed" },
            overlayIds: ["overlay-bela"],
          }),
        ]));
      }
    } finally {
      database.close();
    }
  });

  it("resets variables again for a new stream after offline", async () => {
    const database = new TestD1Database();
    try {
      await insertChannel(database, "kanal-a");
      await database.prepare(
        `INSERT INTO channel_variables (channel_id, name, value, reset_on_stream_start, created_at, updated_at)
         VALUES ('kanal-a', 'score', 42, 1, ?, ?)`,
      ).bind(NOW, NOW).run();
      const dispatch = (subscriptionType: "stream.online" | "stream.offline", receivedAt: string, startedAt?: string) =>
        dispatchEventSubNotification(environment(database), {
          channelId: "kanal-a", subscriptionType, triggerId: `${subscriptionType}-${receivedAt}`,
          payload: startedAt === undefined ? {} : { started_at: startedAt }, receivedAt,
        }, sent(), []);

      await dispatch("stream.online", NOW, "2026-09-19T11:55:00.000Z");
      await database.prepare("UPDATE channel_variables SET value = 9 WHERE channel_id = 'kanal-a' AND name = 'score'").run();
      await dispatch("stream.offline", "2026-09-19T12:05:00.000Z");
      await dispatch("stream.online", "2026-09-19T12:10:00.000Z", "2026-09-19T12:09:00.000Z");

      await expect(database.prepare("SELECT value FROM channel_variables WHERE name = 'score'").first())
        .resolves.toEqual({ value: 0 });
      await expect(database.prepare("SELECT started_at FROM channel_variable_stream_resets WHERE channel_id = 'kanal-a'").first())
        .resolves.toEqual({ started_at: "2026-09-19T12:09:00.000Z" });
    } finally {
      database.close();
    }
  });

  it("switches to a different stream id at an equal started_at instead of treating it as the current session (#192)", async () => {
    const database = new TestD1Database();
    try {
      await insertChannel(database, "kanal-a");
      await insertLoginIdentityAndSession(database, "operator-1");
      await insertMember(database, "kanal-a", "operator-1", "operator");
      await database.prepare(
        `INSERT INTO channel_variables (channel_id, name, value, reset_on_stream_start, created_at, updated_at)
         VALUES ('kanal-a', 'score', 42, 1, ?, ?)`,
      ).bind(NOW, NOW).run();
      const db = database as unknown as D1Database;
      const environmentValue = environment(database);
      const startedAt = "2026-09-19T11:55:00.000Z";
      const dispatchOnline = (streamId: string, receivedAt: string, triggerId: string) =>
        dispatchEventSubNotification(environmentValue, {
          channelId: "kanal-a", subscriptionType: "stream.online", triggerId,
          payload: { started_at: startedAt, id: streamId }, receivedAt,
        }, sent(), []);

      await dispatchOnline("stream-a", NOW, "online-a");
      await setChannelControl(
        db, { userId: "operator-1", sessionId: "session-operator-1" }, "kanal-a", "pause", "until_stream_end",
        "2026-09-19T11:56:00.000Z",
      );
      await database.prepare("UPDATE channel_variables SET value = 9 WHERE channel_id = 'kanal-a' AND name = 'score'").run();

      // Same started_at, a different Twitch stream id: a genuinely new
      // session (e.g. a quick restart), not a duplicate of the current one.
      await dispatchOnline("stream-b", "2026-09-19T12:00:02.000Z", "online-b");

      await expect(database.prepare(
        "SELECT state, stream_id FROM channel_stream_state WHERE channel_id = 'kanal-a'",
      ).first()).resolves.toEqual({ state: "online", stream_id: "stream-b" });
      await expect(readDispatchChannelState(db, "kanal-a", "2026-09-19T12:00:03.000Z")).resolves.toMatchObject({
        controls: { pause: { active: false, mode: null } },
      });
      await expect(database.prepare("SELECT value FROM channel_variables WHERE name = 'score'").first())
        .resolves.toEqual({ value: 0 });
      await expect(database.prepare("SELECT stream_id FROM channel_variable_stream_resets WHERE channel_id = 'kanal-a'").first())
        .resolves.toEqual({ stream_id: "stream-b" });
    } finally {
      database.close();
    }
  });

  it("memoizes one lazy Helix stream lookup for every module in a dispatch", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      const states: string[][] = [];
      const needsState: BotModule = {
        id: "stream-a",
        navigationCategory: "chat",
        settingsSchema: z.object({}),
        defaultSettings: {},
        eventSubTypes: [CHAT_TYPE],
        handleEvent: async (_event: ModuleEvent, context: ModuleExecutionContext) => {
          states.push([await context.streamState(), await context.streamState()]);
          return { actions: [], diagnostics: [] };
        },
      };
      const needsStateAgain: BotModule = {
        ...needsState,
        id: "stream-b",
        handleEvent: async (_event, context) => {
          states.push([await context.streamState()]);
          return { actions: [], diagnostics: [] };
        },
      };
      let streamStateReads = 0;
      const wrappedDb = {
        prepare(sql: string) {
          if (/SELECT[\s\S]*FROM channel_stream_state/u.test(sql)) streamStateReads += 1;
          return database.prepare(sql);
        },
        batch: database.batch.bind(database),
      } as unknown as D1Database;
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(JSON.stringify({ data: [{ id: "live-1" }] }), { status: 200 }),
      );
      await activate(database, "kanal-a", "stream-a");
      await activate(database, "kanal-a", "stream-b");
      await dispatchEventSubNotification(
        { ...environment(database), DB: wrappedDb },
        {
          channelId: "kanal-a", subscriptionType: CHAT_TYPE, triggerId: "stream-trigger", payload: {}, receivedAt: NOW,
        },
        fetcher,
        [needsState, needsStateAgain],
      );

      expect(states).toEqual([["online", "online"], ["online"]]);
      expect(streamStateReads).toBe(1);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(requestedUrl(fetcher.mock.calls[0]?.[0])).toContain("/helix/streams?");
      await expect(database.prepare(
        "SELECT state, source FROM channel_stream_state WHERE channel_id = 'kanal-a'",
      ).first()).resolves.toEqual({ state: "online", source: "helix" });
    } finally {
      database.close();
    }
  });

  it("sends announcements with the app token and Twitch's default color", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      await database.prepare(
        `INSERT INTO bot_channel_status (channel_id, is_moderator, checked_at, reason)
         VALUES ('kanal-a', 1, ?, NULL)`,
      ).bind(NOW).run();
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
      await runDispatch(database, [fakeModule("modul-a", () => ({
        actions: [{ kind: "announcement", text: "Wichtige Nachricht" }],
        diagnostics: [],
      }))], fetcher);

      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(requestedUrl(fetcher.mock.calls[0]?.[0])).toContain("https://api.twitch.tv/helix/chat/announcements?");
      expect(requestedUrl(fetcher.mock.calls[0]?.[0])).toContain("broadcaster_id=kanal-a");
      expect(requestedUrl(fetcher.mock.calls[0]?.[0])).toContain("moderator_id=bot-1");
      expect(requestedUrl(fetcher.mock.calls[0]?.[0])).toContain("for_source_only=true");
      expect(fetcher.mock.calls[0]?.[1]).toMatchObject({
        method: "POST",
        headers: { Authorization: "Bearer app-token", "Client-ID": "client-id" },
        body: JSON.stringify({ message: "Wichtige Nachricht" }),
      });
      await expect(eventLog(database)).resolves.toMatchObject([{ code: "host.announcement.sent" }]);
    } finally {
      database.close();
    }
  });

  it("falls back to a chat message without calling Helix when the bot is not a moderator", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      const fetcher = sent();
      await runDispatch(database, [fakeModule("modul-a", () => ({
        actions: [{ kind: "announcement", text: "Wichtige Nachricht" }],
        diagnostics: [],
      }))], fetcher);

      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(requestedUrl(fetcher.mock.calls[0]?.[0])).toContain("/helix/chat/messages");
      expect(bodyOf(fetcher)).toMatchObject({ for_source_only: true });
      const rows = await eventLog(database);
      expect(rows.map((row) => row.code)).toEqual(["host.announcement.failed", "host.chat.sent"]);
      expect(JSON.parse(rows[0]?.detail_json ?? "{}")).toMatchObject({
        reason: "not_moderator", outcome: "sent_as_message",
      });
    } finally {
      database.close();
    }
  });

  it.each([401, 403, 503])("falls back to chat after announcement HTTP %i", async (status) => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      await database.prepare(
        `INSERT INTO bot_channel_status (channel_id, is_moderator, checked_at, reason)
         VALUES ('kanal-a', 1, ?, NULL)`,
      ).bind(NOW).run();
      const fetcher = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(JSON.stringify({ message: "denied" }), { status }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ is_sent: true, message_id: "fallback-1" }] }), { status: 200 }));
      await runDispatch(database, [fakeModule("modul-a", () => ({
        actions: [{ kind: "announcement", text: "Wichtige Nachricht" }],
        diagnostics: [],
      }))], fetcher);

      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(requestedUrl(fetcher.mock.calls[0]?.[0])).toContain("/helix/chat/announcements?");
      expect(requestedUrl(fetcher.mock.calls[1]?.[0])).toContain("/helix/chat/messages");
      const rows = await eventLog(database);
      expect(rows.map((row) => row.code)).toEqual(["host.announcement.failed", "host.chat.sent"]);
      // Issue #201 follow-up: Twitch's own explanation used to be dropped
      // here -- sendChatAnnouncement's result carried it, but dispatch only
      // ever copied `status` across into the diagnostic.
      expect(JSON.parse(rows[0]?.detail_json ?? "{}")).toMatchObject({
        reason: `http_${String(status)}`, outcome: "sent_as_message", status, twitchMessage: "denied",
      });
    } finally {
      database.close();
    }
  });

  it("truncates a long announcement and records the host diagnostic", async () => {
    const database = new TestD1Database();
    try {
      await withBot(database);
      await database.prepare(
        `INSERT INTO bot_channel_status (channel_id, is_moderator, checked_at, reason)
         VALUES ('kanal-a', 1, ?, NULL)`,
      ).bind(NOW).run();
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
      await runDispatch(database, [fakeModule("modul-a", () => ({
        actions: [{ kind: "announcement", text: "x".repeat(501) }],
        diagnostics: [],
      }))], fetcher);

      const requestBody = bodyOf(fetcher);
      expect((requestBody.message as string).length).toBe(500);
      expect(requestBody.message).toBe(`${"x".repeat(499)}…`);
      await expect(eventLog(database)).resolves.toMatchObject([
        { code: "template_truncated" }, { code: "host.announcement.sent" },
      ]);
    } finally {
      database.close();
    }
  });

  it("updates the cached channel game straight from a channel.update notification's category", async () => {
    const database = new TestD1Database();
    try {
      await insertChannel(database, "kanal-a");
      const updateCachedChannelGameId = vi.fn().mockResolvedValue(undefined);
      const runtime = {
        ...environment(database),
        CHANNEL: {
          idFromName: (channelId: string) => channelId,
          get: () => ({ updateCachedChannelGameId }),
        },
      } as unknown as Env;

      await dispatchEventSubNotification(runtime, {
        channelId: "kanal-a",
        subscriptionType: "channel.update",
        triggerId: "update-1",
        payload: { category_id: "509658", category_name: "Just Chatting" },
        receivedAt: NOW,
      }, vi.fn(), []);

      expect(updateCachedChannelGameId).toHaveBeenCalledWith("509658", expect.any(Number));
      await expect(database.prepare(
        "SELECT game_id, game_name FROM channel_game_history WHERE channel_id = 'kanal-a'",
      ).first()).resolves.toEqual({ game_id: "509658", game_name: "Just Chatting" });
    } finally {
      database.close();
    }
  });

  it("clears the cached channel game when channel.update reports no category", async () => {
    const database = new TestD1Database();
    try {
      await insertChannel(database, "kanal-a");
      const updateCachedChannelGameId = vi.fn().mockResolvedValue(undefined);
      const runtime = {
        ...environment(database),
        CHANNEL: {
          idFromName: (channelId: string) => channelId,
          get: () => ({ updateCachedChannelGameId }),
        },
      } as unknown as Env;

      await dispatchEventSubNotification(runtime, {
        channelId: "kanal-a",
        subscriptionType: "channel.update",
        triggerId: "update-2",
        payload: { category_id: "", category_name: "" },
        receivedAt: NOW,
      }, vi.fn(), []);

      expect(updateCachedChannelGameId).toHaveBeenCalledWith(null, expect.any(Number));
    } finally {
      database.close();
    }
  });

  it("falls back to Helix when the Durable Object's cached game lookup fails", async () => {
    const database = new TestD1Database();
    try {
      await insertChannel(database, "kanal-a");
      await insertAppAccessToken(
        database,
        await encryptJson({ token: "app-token" }, parseKeyRing(keyRing)),
        "2099-09-21T00:00:00.000Z",
        NOW,
        NOW,
      );
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(JSON.stringify({ data: [{ title: "Live", game_name: "Some Game", game_id: "77" }] }), { status: 200 }),
      );
      const seenGameIds: (string | null)[] = [];
      const module: BotModule = {
        id: "modul-a",
        navigationCategory: "chat",
        settingsSchema: z.object({ prefix: z.string() }),
        defaultSettings: { prefix: "!" },
        eventSubTypes: [CHAT_TYPE],
        handleEvent: async (_event, context) => {
          seenGameIds.push(await context.channelGameId?.() ?? null);
          return { actions: [], diagnostics: [] };
        },
      };
      const runtime = {
        ...environment(database),
        CHANNEL: {
          idFromName: (channelId: string) => channelId,
          get: () => ({
            recordChatActivity: vi.fn().mockResolvedValue(0),
            claimAutomatedChatOutput: vi.fn().mockResolvedValue(true),
            isRecentBotChatMessage: vi.fn().mockResolvedValue(false),
            getChatActivityCount: vi.fn().mockResolvedValue(0),
            getCachedChannelGameId: vi.fn().mockRejectedValue(new Error("Durable Object unavailable")),
          }),
        },
      } as unknown as Env;

      await activate(database, "kanal-a", module.id);
      await dispatchEventSubNotification(runtime, {
        channelId: "kanal-a",
        subscriptionType: CHAT_TYPE,
        triggerId: "trigger-1",
        payload: { message: { text: "!hallo" }, chatter_user_id: "user-1", chatter_user_login: "alice" },
        receivedAt: NOW,
      }, fetcher, [module]);

      expect(seenGameIds).toEqual(["77"]);
      expect(requestedUrl(fetcher.mock.calls.at(-1)?.[0])).toContain("/helix/channels?");
    } finally {
      database.close();
    }
  });

  it("shares short-lived Twitch lookups across events and invalidates channel and stream values", async () => {
    const database = new TestD1Database();
    try {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(NOW));
      await insertChannel(database, "cache-channel");
      await insertAppAccessToken(
        database,
        await encryptJson({ token: "app-token" }, parseKeyRing(keyRing)),
        "2099-09-21T00:00:00.000Z",
        NOW,
        NOW,
      );
      const seen: Array<{ title: string | null; viewers: number | null; createdAt: string | null }> = [];
      const module: BotModule = {
        id: "twitch-cache",
        navigationCategory: "chat",
        settingsSchema: z.object({ prefix: z.string() }),
        defaultSettings: { prefix: "!" },
        eventSubTypes: [CHAT_TYPE, "channel.update", "stream.online"],
        handleEvent: async (_event, context) => {
          const info = await context.channelInfo();
          seen.push({
            title: info?.title ?? null,
            viewers: info?.viewerCount ?? null,
            createdAt: await context.userCreatedAt("user-a"),
          });
          return { actions: [], diagnostics: [] };
        },
      };
      await activate(database, "cache-channel", module.id);
      let channelLookups = 0;
      let streamLookups = 0;
      let userLookups = 0;
      const fetcher = vi.fn<typeof fetch>().mockImplementation((input) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.pathname.endsWith("/channels")) {
          channelLookups += 1;
          return Promise.resolve(new Response(JSON.stringify({ data: [{
            title: `Title ${String(channelLookups)}`,
            game_name: "Game",
            game_id: "77",
          }] }), { status: 200 }));
        }
        if (url.pathname.endsWith("/streams")) {
          streamLookups += 1;
          return Promise.resolve(new Response(JSON.stringify({ data: [{
            started_at: "2026-09-19T11:00:00.000Z",
            viewer_count: 20 + streamLookups,
          }] }), { status: 200 }));
        }
        if (url.pathname.endsWith("/users")) {
          userLookups += 1;
          return Promise.resolve(new Response(JSON.stringify({ data: [{ created_at: "2020-01-01T00:00:00.000Z" }] }), { status: 200 }));
        }
        return Promise.reject(new Error(`Unexpected Helix request: ${url.pathname}.`));
      });
      const send = async (subscriptionType: string, triggerId: string, payload: Record<string, unknown> = {}): Promise<void> => {
        await dispatchEventSubNotification(environment(database), {
          channelId: "cache-channel",
          subscriptionType,
          triggerId,
          payload,
          receivedAt: NOW,
          eventSubTimestamp: NOW,
        }, fetcher, [module]);
      };

      await send(CHAT_TYPE, "chat-1");
      await send(CHAT_TYPE, "chat-2");
      expect(fetcher).toHaveBeenCalledTimes(3);
      expect(seen.slice(0, 2)).toEqual([
        { title: "Title 1", viewers: 21, createdAt: "2020-01-01T00:00:00.000Z" },
        { title: "Title 1", viewers: 21, createdAt: "2020-01-01T00:00:00.000Z" },
      ]);

      await vi.advanceTimersByTimeAsync(15_001);
      await send(CHAT_TYPE, "chat-after-cache-expiry");
      expect(channelLookups).toBe(2);
      expect(streamLookups).toBe(2);

      await send("channel.update", "channel-update", { title: "New title", category_id: "77", category_name: "Game" });
      expect(channelLookups).toBe(3);
      expect(streamLookups).toBe(2);
      await send("stream.online", "stream-online", { id: "stream-1", started_at: "2026-09-19T11:00:00.000Z" });

      expect(channelLookups).toBe(3);
      expect(streamLookups).toBe(3);
      expect(userLookups).toBe(1);
      expect(seen.slice(2)).toEqual([
        { title: "Title 2", viewers: 22, createdAt: "2020-01-01T00:00:00.000Z" },
        { title: "Title 3", viewers: 22, createdAt: "2020-01-01T00:00:00.000Z" },
        { title: "Title 3", viewers: 23, createdAt: "2020-01-01T00:00:00.000Z" },
      ]);
    } finally {
      vi.useRealTimers();
      database.close();
    }
  });
});
