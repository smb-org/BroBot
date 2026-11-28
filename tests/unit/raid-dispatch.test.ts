import { describe, expect, it, vi } from "vitest";

import { raidModule } from "../../src/modules/raid";
import { encryptJson, parseKeyRing } from "../../src/worker/auth/crypto";
import {
  upsertBotIdentity,
} from "../../src/worker/db/bot-identity";
import { dispatchEventSubNotification, type DispatchEnvironment } from "../../src/worker/dispatch";
import { insertAppAccessToken, insertChannel, jsonResponse } from "./fixtures";
import { TestD1Database } from "./test-d1";

const KEY_RING = JSON.stringify({
  active: { id: "aktiv", key: Buffer.from(new Uint8Array(32).fill(5)).toString("base64url") },
  retired: [],
});

const jsonRecord = (value: string): Record<string, unknown> => {
  const parsed = JSON.parse(value) as unknown;
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : {};
};

describe("Raid dispatch", () => {
  it("records the source login on a confirmed automatic raid shoutout", async () => {
    const database = new TestD1Database();
    try {
      await insertChannel(database, "kanal-a");
      await upsertBotIdentity(database as unknown as D1Database, {
        id: 1,
        userId: "bot-1",
        login: "brobot",
        scopesJson: "[]",
        accessTokenCiphertext: await encryptJson({ token: "bot-token" }, parseKeyRing(KEY_RING)),
        refreshTokenCiphertext: await encryptJson({ token: "refresh" }, parseKeyRing(KEY_RING)),
        expiresAt: "2026-09-20T00:00:00.000Z",
        createdAt: "2026-09-19T00:00:00.000Z",
        updatedAt: "2026-09-19T00:00:00.000Z",
      });
      await insertAppAccessToken(
        database,
        await encryptJson({ token: "app-token" }, parseKeyRing(KEY_RING)),
        "2099-09-21T00:00:00.000Z",
        "2026-09-19T00:00:00.000Z",
        "2026-09-19T00:00:00.000Z",
      );
      await database.prepare(
        "INSERT INTO channel_modules (channel_id, module_id, enabled, settings) VALUES (?, ?, 1, ?)",
      ).bind("kanal-a", raidModule.id, JSON.stringify({ ...raidModule.defaultSettings, textLong: "", textShort: "" })).run();

      await dispatchEventSubNotification({
        DB: database as unknown as D1Database,
        TWITCH_CLIENT_ID: "client-id",
        TWITCH_CLIENT_SECRET: "client-secret",
        TOKEN_ENCRYPTION_KEYS: KEY_RING,
      }, {
        channelId: "kanal-a",
        subscriptionType: "channel.raid",
        subscriptionVariant: "incoming",
        triggerId: "raid-trigger",
        payload: {
          from_broadcaster_user_id: "quelle-1",
          from_broadcaster_user_login: "quelle",
          from_broadcaster_user_name: "Quelle",
          to_broadcaster_user_id: "kanal-a",
          viewers: 8,
        },
        receivedAt: "2026-09-20T10:00:00.000Z",
      }, vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 })), [raidModule]);

      const event = await database.prepare(
        "SELECT detail_json FROM event_log WHERE code = 'host.shoutout.sent'",
      ).first<{ detail_json: string }>();

      expect(jsonRecord(event?.detail_json ?? "{}")).toMatchObject({ to: "quelle-1", toLogin: "quelle" });
    } finally {
      database.close();
    }
  });

  it("sends the full chat text despite a failed shoutout", async () => {
    const database = new TestD1Database();
    try {
      await insertChannel(database, "kanal-a");
      await upsertBotIdentity(database as unknown as D1Database, {
        id: 1,
        userId: "bot-1",
        login: "brobot",
        scopesJson: "[]",
        accessTokenCiphertext: await encryptJson({ token: "bot-token" }, parseKeyRing(KEY_RING)),
        refreshTokenCiphertext: await encryptJson({ token: "refresh" }, parseKeyRing(KEY_RING)),
        expiresAt: "2026-09-20T00:00:00.000Z",
        createdAt: "2026-09-19T00:00:00.000Z",
        updatedAt: "2026-09-19T00:00:00.000Z",
      });
      await insertAppAccessToken(
        database,
        await encryptJson({ token: "app-token" }, parseKeyRing(KEY_RING)),
        "2099-09-21T00:00:00.000Z",
        "2026-09-19T00:00:00.000Z",
        "2026-09-19T00:00:00.000Z",
      );
      await database.prepare(
        "INSERT INTO channel_modules (channel_id, module_id, enabled, settings) VALUES (?, ?, 1, ?)",
      ).bind("kanal-a", raidModule.id, JSON.stringify({
        ...raidModule.defaultSettings,
        textLong: "Willkommen {legacy_token} {channel}",
      })).run();

      const fetcher = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(jsonResponse({
          error: "Too Many Requests",
          status: 429,
          message: "Shoutout cooldown active",
        }, 429))
        .mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ is_sent: true, message_id: "chat-1" }] }), { status: 200 }));
      const writeModuleStorageValue = vi.fn().mockResolvedValue(undefined);
      const scheduleModuleAlarm = vi.fn<(
        moduleId: string,
        handlerKey: string,
        alarmKey: string,
        deadline: number,
        ownerRevision?: number,
        streamGeneration?: number | null,
      ) => Promise<void>>()
        .mockRejectedValueOnce(new Error("alarm enqueue unavailable"))
        .mockResolvedValue(undefined);
      const claimAutomatedChatOutput = vi.fn().mockResolvedValue(true);
      const claimRaidShoutout = vi.fn().mockResolvedValue({ claimed: true });
      const finishRaidShoutoutClaim = vi.fn().mockResolvedValue(undefined);
      const object = {
        writeModuleStorageValue,
        scheduleModuleAlarm,
        claimAutomatedChatOutput,
        claimRaidShoutout,
        finishRaidShoutoutClaim,
      };
      const environment = {
        DB: database as unknown as D1Database,
        TWITCH_CLIENT_ID: "client-id",
        TWITCH_CLIENT_SECRET: "client-secret",
        TOKEN_ENCRYPTION_KEYS: KEY_RING,
        CHANNEL: { idFromName: () => "kanal-a", get: () => object },
      } as unknown as DispatchEnvironment;
      const scheduleStartedAt = Date.now();

      await dispatchEventSubNotification({
        ...environment,
      }, {
        channelId: "kanal-a",
        subscriptionType: "channel.raid",
        subscriptionVariant: "incoming",
        triggerId: "raid-trigger",
        payload: {
          from_broadcaster_user_id: "quelle-1",
          from_broadcaster_user_login: "quelle",
          to_broadcaster_user_id: "kanal-a",
          viewers: 8,
        },
        receivedAt: "2026-09-20T10:00:00.000Z",
      }, fetcher, [raidModule]);

      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(claimRaidShoutout).toHaveBeenCalledWith("raid:raid-trigger:shoutout");
      expect(finishRaidShoutoutClaim).toHaveBeenCalledWith(
        "raid:raid-trigger:shoutout",
        expect.objectContaining({ kind: "rate_limited", retryAt: expect.any(Number) as number }),
      );
      expect(writeModuleStorageValue).toHaveBeenCalledWith("raid", "action:raid:raid-trigger:shoutout:retry", expect.objectContaining({
        triggerId: "raid-trigger",
        action: { kind: "shoutout", targetChannelId: "quelle-1", targetLogin: "quelle" },
        retried: true,
      }));
      expect(scheduleModuleAlarm).toHaveBeenCalledWith(
        "raid",
        "actions",
        "raid:raid-trigger:shoutout:retry",
        expect.any(Number),
        undefined,
        null,
      );
      expect(scheduleModuleAlarm).toHaveBeenCalledTimes(2);
      const scheduledAt = scheduleModuleAlarm.mock.calls[0]?.[3];
      expect(typeof scheduledAt).toBe("number");
      expect(scheduledAt).toBeGreaterThanOrEqual(scheduleStartedAt + 120_000);
      const rows = await database.prepare("SELECT code, detail_json FROM event_log ORDER BY rowid").all<{ code: string; detail_json: string }>();
      expect(rows.results.map((row) => row.code)).toEqual(["raid.shoutout", "host.chat.sent"]);
      expect(jsonRecord(rows.results[1]?.detail_json ?? "{}").text).toBe("Willkommen {legacy_token} quelle");
    } finally {
      database.close();
    }
  });
});
