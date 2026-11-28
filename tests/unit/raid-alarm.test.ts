import { afterEach, describe, expect, it, vi } from "vitest";

import type { ModuleAlarmContext } from "../../src/modules/contract";
import { raidModule } from "../../src/modules/raid";
import { handleRaidAlarm } from "../../src/modules/raid/alarm";
import type { RaidAlarmPayload } from "../../src/modules/raid/alarm-contract";
import { insertChannel } from "./fixtures";
import { TestD1Database } from "./test-d1";

const TARGET_ID = "source-4";
const TRIGGER_ID = "raid-alarm-1";
const SOURCE_LOGIN = "kind_raider";

const shoutoutPayload = (retried = false): RaidAlarmPayload => ({
  triggerId: TRIGGER_ID,
  action: { kind: "shoutout", targetChannelId: TARGET_ID, targetLogin: SOURCE_LOGIN },
  retried,
});

const welcomePayload = (): RaidAlarmPayload => ({
  triggerId: TRIGGER_ID,
  action: { kind: "chat", text: "Welcome kind_raider!", target: "all_chats" },
  retried: false,
});

const makeAlarmContext = async (payloads: Readonly<Record<string, RaidAlarmPayload>>, overrides: {
  streamState?: "online" | "offline" | "unknown";
  sendShoutout?: ModuleAlarmContext["sendShoutout"];
  recoverShoutoutDiagnostic?: ModuleAlarmContext["recoverShoutoutDiagnostic"];
  schedule?: ModuleAlarmContext["schedule"];
  values?: Map<string, unknown>;
} = {}) => {
  const database = new TestD1Database();
  await insertChannel(database, "kanal-a");
  await database.prepare(
    "INSERT INTO channel_modules (channel_id, module_id, enabled, settings) VALUES (?, ?, 1, ?)",
  ).bind("kanal-a", raidModule.id, JSON.stringify(raidModule.defaultSettings)).run();
  const values = overrides.values ?? new Map<string, unknown>(Object.entries(payloads).map(([key, payload]) => [`action:${key}`, payload]));
  const diagnostics: Array<{ triggerId: string; entries: readonly unknown[] }> = [];
  const context = {
    DB: database as unknown as D1Database,
    channelId: "kanal-a",
    channelLanguage: () => Promise.resolve("en"),
    secureRandomInteger: (maximumExclusive: number) => maximumExclusive > 0 ? 0 : 0,
    streamState: () => Promise.resolve(overrides.streamState ?? "online"),
    storage: {
      get: (key: string) => Promise.resolve(values.get(key)),
      put: (key: string, value: unknown) => { values.set(key, value); return Promise.resolve(); },
      delete: (key: string) => Promise.resolve(values.delete(key)),
    },
    schedule: overrides.schedule ?? vi.fn().mockResolvedValue(undefined),
    sendChat: vi.fn().mockResolvedValue({
      sent: true,
      reason: null,
      retryable: false,
      delivery: "delivered" as const,
      detail: { text: "Welcome kind_raider!" },
    }),
    sendShoutout: overrides.sendShoutout ?? vi.fn().mockResolvedValue({
      sent: true,
      reason: null,
      detail: { from: "kanal-a", to: TARGET_ID },
    }),
    recoverShoutoutDiagnostic: overrides.recoverShoutoutDiagnostic,
    writeDiagnostics: vi.fn((triggerId: string, entries: readonly unknown[]) => {
      diagnostics.push({ triggerId, entries });
      return Promise.resolve();
    }),
  } as unknown as ModuleAlarmContext;
  return { context, database, diagnostics, values };
};

const alarmStorageKey = (alarmKey: string): string => `action:${alarmKey}`;

afterEach(() => {
  vi.useRealTimers();
});

describe("Raid action alarm", () => {
  it("sends delayed welcome chat with its stored text and target", async () => {
    const alarmKey = `raid:${TRIGGER_ID}:welcome`;
    const { context, database, diagnostics, values } = await makeAlarmContext({ [alarmKey]: welcomePayload() });
    try {
      await handleRaidAlarm(context, alarmKey);

      expect(context.sendChat).toHaveBeenCalledWith(
        "Welcome kind_raider!",
        alarmKey,
        [],
        expect.any(Function),
        "all_chats",
        { automated: false },
      );
      expect(context.sendChat).toHaveBeenCalledTimes(1);
      expect(diagnostics).toContainEqual(expect.objectContaining({
        triggerId: TRIGGER_ID,
        entries: [{ code: "host.chat.sent", detail: { text: "Welcome kind_raider!" } }],
      }));
      expect(values.has(alarmStorageKey(alarmKey))).toBe(false);
    } finally {
      database.close();
    }
  });

  it("records a delayed welcome rejection before consuming its payload", async () => {
    const alarmKey = `raid:${TRIGGER_ID}:welcome`;
    const { context, database, diagnostics, values } = await makeAlarmContext({ [alarmKey]: welcomePayload() });
    vi.mocked(context.sendChat).mockResolvedValue({
      sent: false,
      reason: "twitch_error",
      retryable: false,
      delivery: "failed",
      detail: { text: "Welcome kind_raider!", status: 500, twitchMessage: "Chat unavailable" },
    });
    try {
      await handleRaidAlarm(context, alarmKey);

      expect(diagnostics).toContainEqual(expect.objectContaining({
        triggerId: TRIGGER_ID,
        entries: [{
          code: "host.chat.failed",
          detail: { reason: "twitch_error", text: "Welcome kind_raider!", status: 500, twitchMessage: "Chat unavailable" },
        }],
      }));
      expect(values.has(alarmStorageKey(alarmKey))).toBe(false);
    } finally {
      database.close();
    }
  });

  it("records delayed welcome suppression before consuming its payload", async () => {
    const alarmKey = `raid:${TRIGGER_ID}:welcome`;
    const { context, database, diagnostics, values } = await makeAlarmContext({ [alarmKey]: welcomePayload() });
    vi.mocked(context.sendChat).mockResolvedValue({
      sent: false,
      reason: "channel_muted",
      retryable: false,
      delivery: "not_attempted",
      detail: { text: "Welcome kind_raider!" },
    });
    try {
      await handleRaidAlarm(context, alarmKey);

      expect(diagnostics).toContainEqual(expect.objectContaining({
        triggerId: TRIGGER_ID,
        entries: [{ code: "host.action.suppressed", detail: { action: "chat", reason: "channel_muted" } }],
      }));
      expect(values.has(alarmStorageKey(alarmKey))).toBe(false);
    } finally {
      database.close();
    }
  });

  it("records a delayed shoutout success through the host alarm capability", async () => {
    const alarmKey = `raid:${TRIGGER_ID}:shoutout`;
    const sendShoutout = vi.fn().mockResolvedValue({ sent: true, reason: null, detail: { from: "kanal-a", to: TARGET_ID } });
    const { context, database, diagnostics, values } = await makeAlarmContext({ [alarmKey]: shoutoutPayload() }, { sendShoutout });
    try {
      await handleRaidAlarm(context, alarmKey);

      expect(sendShoutout).toHaveBeenCalledWith(TARGET_ID, alarmKey, {
        triggerId: TRIGGER_ID,
        targetLogin: SOURCE_LOGIN,
        retried: false,
      });
      expect(sendShoutout).toHaveBeenCalledTimes(1);
      expect(diagnostics).toContainEqual(expect.objectContaining({
        triggerId: TRIGGER_ID,
        entries: [{ code: "host.shoutout.sent", detail: { from: "kanal-a", to: TARGET_ID, toLogin: SOURCE_LOGIN } }],
      }));
      expect(values.has(alarmStorageKey(alarmKey))).toBe(false);
    } finally {
      database.close();
    }
  });

  it("records a delayed shoutout failure before consuming its payload", async () => {
    const alarmKey = `raid:${TRIGGER_ID}:shoutout`;
    const sendShoutout = vi.fn().mockResolvedValue({
      sent: false,
      reason: "app_token_unavailable",
      detail: { from: "kanal-a", to: TARGET_ID },
    });
    const { context, database, diagnostics, values } = await makeAlarmContext({ [alarmKey]: shoutoutPayload() }, { sendShoutout });
    try {
      await handleRaidAlarm(context, alarmKey);

      expect(diagnostics).toContainEqual(expect.objectContaining({
        triggerId: TRIGGER_ID,
        entries: [{
          code: "host.shoutout.failed",
          detail: { cause: "app_token_unavailable", from: "kanal-a", to: TARGET_ID, toLogin: SOURCE_LOGIN },
        }],
      }));
      expect(values.has(alarmStorageKey(alarmKey))).toBe(false);
    } finally {
      database.close();
    }
  });

  it("records an offline delayed action as skipped", async () => {
    const alarmKey = `raid:${TRIGGER_ID}:welcome`;
    const { context, database, diagnostics } = await makeAlarmContext({ [alarmKey]: welcomePayload() }, { streamState: "offline" });
    try {
      await handleRaidAlarm(context, alarmKey);

      expect(context.sendChat).not.toHaveBeenCalled();
      expect(diagnostics).toContainEqual(expect.objectContaining({
        triggerId: TRIGGER_ID,
        entries: [{ code: "raid.delayed_skipped", detail: { action: "welcome", reason: "stream_offline" } }],
      }));
    } finally {
      database.close();
    }
  });

  it("recovers an owed shoutout diagnostic before offline cleanup", async () => {
    const alarmKey = `raid:${TRIGGER_ID}:shoutout:retry`;
    const recoverShoutoutDiagnostic = vi.fn().mockResolvedValue(true);
    const { context, database, diagnostics, values } = await makeAlarmContext(
      { [alarmKey]: shoutoutPayload(true) },
      { streamState: "offline", recoverShoutoutDiagnostic },
    );
    try {
      await handleRaidAlarm(context, alarmKey);

      expect(recoverShoutoutDiagnostic).toHaveBeenCalledWith(alarmKey);
      expect(context.sendShoutout).not.toHaveBeenCalled();
      expect(diagnostics).toEqual([]);
      expect(values.has(alarmStorageKey(alarmKey))).toBe(false);
    } finally {
      database.close();
    }
  });

  it("records a disabled raid module as skipped", async () => {
    const alarmKey = `raid:${TRIGGER_ID}:welcome`;
    const { context, database, diagnostics } = await makeAlarmContext({ [alarmKey]: welcomePayload() });
    try {
      await database.prepare("UPDATE channel_modules SET enabled = 0 WHERE channel_id = ? AND module_id = ?")
        .bind("kanal-a", raidModule.id).run();
      await handleRaidAlarm(context, alarmKey);

      expect(context.sendChat).not.toHaveBeenCalled();
      expect(diagnostics).toContainEqual(expect.objectContaining({
        triggerId: TRIGGER_ID,
        entries: [{ code: "raid.delayed_skipped", detail: { action: "welcome", reason: "module_disabled" } }],
      }));
    } finally {
      database.close();
    }
  });

  it("delegates a first cooldown retry to the host claim transaction", async () => {
    const alarmKey = `raid:${TRIGGER_ID}:shoutout`;
    const sendShoutout = vi.fn().mockResolvedValue({
      sent: false,
      reason: "rate_limited",
      retryAt: Date.now() + 120_000,
      detail: { from: "kanal-a", to: TARGET_ID },
    });
    const { context, database, diagnostics, values } = await makeAlarmContext({ [alarmKey]: shoutoutPayload() }, { sendShoutout });
    try {
      await handleRaidAlarm(context, alarmKey);

      expect(sendShoutout).toHaveBeenCalledWith(TARGET_ID, alarmKey, {
        triggerId: TRIGGER_ID,
        targetLogin: SOURCE_LOGIN,
        retried: false,
      });
      expect(context.schedule).not.toHaveBeenCalled();
      expect(diagnostics).toEqual([]);
      expect(values.has(alarmStorageKey(alarmKey))).toBe(false);
    } finally {
      database.close();
    }
  });

  it("keeps a host-preserved retry payload when the retry is not ready", async () => {
    const alarmKey = `raid:${TRIGGER_ID}:shoutout:retry`;
    const values = new Map<string, unknown>([[alarmStorageKey(alarmKey), shoutoutPayload(true)]]);
    const sendShoutout = vi.fn().mockResolvedValue({
      sent: false,
      reason: "retry_pending",
      retryAt: Date.now() + 60_000,
      detail: { from: "kanal-a", to: TARGET_ID },
    });
    const { context, database, diagnostics } = await makeAlarmContext({}, { values, sendShoutout });
    try {
      await handleRaidAlarm(context, alarmKey);

      expect(sendShoutout).toHaveBeenCalledWith(TARGET_ID, alarmKey, {
        triggerId: TRIGGER_ID,
        targetLogin: SOURCE_LOGIN,
        retried: true,
      });
      expect(context.schedule).not.toHaveBeenCalled();
      expect(diagnostics).toEqual([]);
      expect(values.has(alarmStorageKey(alarmKey))).toBe(true);
    } finally {
      database.close();
    }
  });

  it("records the first credential failure while keeping the retry payload", async () => {
    const alarmKey = `raid:${TRIGGER_ID}:shoutout:retry`;
    const values = new Map<string, unknown>([[alarmStorageKey(alarmKey), shoutoutPayload(true)]]);
    const sendShoutout = vi.fn().mockResolvedValue({
      sent: false,
      reason: "retry_pending",
      retryAt: Date.now() + 60_000,
      detail: { from: "kanal-a", to: TARGET_ID },
      retryDiagnostic: {
        cause: "app_token_unavailable",
        detail: { from: "kanal-a", to: TARGET_ID },
      },
    });
    const { context, database, diagnostics } = await makeAlarmContext({}, { values, sendShoutout });
    try {
      await handleRaidAlarm(context, alarmKey);

      expect(diagnostics).toContainEqual(expect.objectContaining({
        triggerId: TRIGGER_ID,
        entries: [{
          code: "host.shoutout.failed",
          detail: {
            cause: "app_token_unavailable",
            from: "kanal-a",
            to: TARGET_ID,
            toLogin: SOURCE_LOGIN,
            retried: true,
          },
        }],
      }));
      expect(values.has(alarmStorageKey(alarmKey))).toBe(true);
    } finally {
      database.close();
    }
  });

  it("drops a retry rejected again and records the cause and retried flag", async () => {
    vi.useFakeTimers();
    const attemptTime = Date.parse("2026-10-01T10:00:00.000Z");
    vi.setSystemTime(attemptTime);
    const alarmKey = `raid:${TRIGGER_ID}:shoutout:retry`;
    const sendShoutout = vi.fn().mockResolvedValue({
      sent: false,
      reason: "rate_limited" as const,
      detail: { from: "kanal-a", to: TARGET_ID, status: 429 },
    });
    const { context, database, diagnostics } = await makeAlarmContext({ [alarmKey]: shoutoutPayload(true) }, { sendShoutout });
    try {
      await handleRaidAlarm(context, alarmKey);

      expect(sendShoutout).toHaveBeenCalledTimes(1);
      expect(context.schedule).not.toHaveBeenCalled();
      expect(diagnostics).toContainEqual(expect.objectContaining({
        triggerId: TRIGGER_ID,
        entries: [{ code: "host.shoutout.failed", detail: { cause: "rate_limited", retried: true, from: "kanal-a", to: TARGET_ID, status: 429, toLogin: SOURCE_LOGIN } }],
      }));
    } finally {
      database.close();
    }
  });

  it("does not resend after a completed alarm payload has been removed", async () => {
    const alarmKey = `raid:${TRIGGER_ID}:shoutout`;
    const sendShoutout = vi.fn().mockResolvedValue({ sent: true, reason: null, detail: { from: "kanal-a", to: TARGET_ID } });
    const { context, database } = await makeAlarmContext({ [alarmKey]: shoutoutPayload() }, { sendShoutout });
    try {
      await handleRaidAlarm(context, alarmKey);
      await handleRaidAlarm(context, alarmKey);

      expect(sendShoutout).toHaveBeenCalledTimes(1);
    } finally {
      database.close();
    }
  });
});
