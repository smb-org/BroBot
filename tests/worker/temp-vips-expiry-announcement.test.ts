import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { runMigrations } from "./points-test-helpers";
import type { TempVipOutboxEvent } from "../../src/worker/durable/temp-vips";
import { TempVipStore } from "../../src/worker/durable/temp-vips";
import {
  claimModuleAlarmSend,
  finishModuleAlarmSend,
  type ClaimStorage,
} from "../../src/worker/durable/module-alarm-send-claims";
import {
  flushTempVipOutboxEvents,
  sendTempVipExpiryAnnouncement,
  tempVipExpiryAnnouncementKey,
} from "../../src/worker/durable/temp-vip-outbox";

const EXPIRES_AT = "2026-11-10T12:00:00.000Z";
const BASE_NOW = "2026-11-10T12:01:00.000Z";
const namespace = (env as unknown as { CHANNEL: Env["CHANNEL"] }).CHANNEL;
let serial = 0;
const event = (overrides: Partial<TempVipOutboxEvent> = {}): TempVipOutboxEvent => ({
  eventId: "outbox-expired",
  operationId: "expire-viewer",
  createdAt: EXPIRES_AT,
  actorUserId: null,
  code: "temp_vips.ended",
  detail: {
    userId: "viewer_742",
    login: "pixel_viewer",
    displayName: "Pixel Viewer",
    expiresAt: EXPIRES_AT,
    reason: "expired",
  },
  ...overrides,
});

const expiredEventFromStore = async (): Promise<TempVipOutboxEvent> => {
  const channelId = `vip-expiry-announcement-${String(++serial)}`;
  return runInDurableObject(namespace.get(namespace.idFromName(channelId)), async (_instance, state) => {
    const store = new TempVipStore(state.storage, {
      channelId,
      now: () => new Date().toISOString(),
      twitch: {
        get: vi.fn().mockResolvedValue({ ok: true as const, isVip: true }),
        add: vi.fn().mockResolvedValue({ ok: true as const }),
        remove: async (_userId, beforeAttempt) => await beforeAttempt()
          ? { ok: true as const }
          : { ok: false as const, reason: "precondition_failed" },
      },
      scheduleAlarm: vi.fn().mockResolvedValue(undefined),
    });
    state.storage.sql.exec(
      `INSERT INTO temp_vips
        (user_id, user_login, user_display_name, expires_at, granted_at, source)
       VALUES (?, ?, ?, ?, ?, 'dashboard')`,
      "viewer_742",
      "pixel_viewer",
      "Pixel Viewer",
      EXPIRES_AT,
      new Date(Date.parse(EXPIRES_AT) - 86_400_000).toISOString(),
    );
    await store.runExpiry(BASE_NOW);
    const ended = store.pendingOutbox().find((outboxEvent) => outboxEvent.code === "temp_vips.ended");
    if (ended === undefined) throw new Error("Expiry did not write its ended event.");
    return ended;
  });
};

beforeAll(runMigrations);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(BASE_NOW));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("temporary VIP expiry announcement outbox", () => {
  it("uses one stable key and posts only once when a flush retries after delivery", async () => {
    const currentEvent = await expiredEventFromStore();
    const postedKeys = new Set<string>();
    let postCount = 0;
    let acknowledgeCalls = 0;
    const send = vi.fn((_text: string, key: string) => {
      if (!postedKeys.has(key)) {
        postedKeys.add(key);
        postCount += 1;
      }
      return Promise.resolve({ retryable: false, delivery: "delivered" });
    });
    const announce = (outboxEvent: TempVipOutboxEvent) => sendTempVipExpiryAnnouncement(outboxEvent, {
      now: () => Date.parse(EXPIRES_AT) + 60_000,
      isEnabled: () => Promise.resolve(true),
      language: () => Promise.resolve("en" as const),
      send,
    });
    const flush = () => flushTempVipOutboxEvents([currentEvent], {
      writeEventLog: () => Promise.resolve(),
      acknowledge: () => {
        acknowledgeCalls += 1;
        return acknowledgeCalls === 1 ? Promise.reject(new Error("outbox acknowledgement failed")) : Promise.resolve();
      },
      announceExpiry: announce,
    });

    await expect(flush()).rejects.toThrow("outbox acknowledgement failed");
    await expect(flush()).resolves.toBeUndefined();

    expect(tempVipExpiryAnnouncementKey(currentEvent)).toBe(`temp-vip-expired:viewer_742:${EXPIRES_AT}`);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenNthCalledWith(1, "Pixel Viewer is no longer a VIP, their time is up.", `temp-vip-expired:viewer_742:${EXPIRES_AT}`, expect.any(Function));
    expect(send.mock.calls[0]?.[1]).toBe(send.mock.calls[1]?.[1]);
    expect(postCount).toBe(1);
  });

  it("acknowledges an expiry without posting when announcements are off", async () => {
    const send = vi.fn();
    const acknowledge = vi.fn(() => Promise.resolve());

    await flushTempVipOutboxEvents([event()], {
      writeEventLog: () => Promise.resolve(),
      acknowledge,
      announceExpiry: (outboxEvent) => sendTempVipExpiryAnnouncement(outboxEvent, {
        now: () => Date.parse(EXPIRES_AT),
        isEnabled: () => Promise.resolve(false),
        language: () => Promise.resolve("de" as const),
        send,
      }),
    });

    expect(send).not.toHaveBeenCalled();
    expect(acknowledge).toHaveBeenCalledWith(["outbox-expired"]);
  });

  it("keeps a rate-limited expiry in the outbox for a later flush", async () => {
    let attempts = 0;
    const acknowledge = vi.fn(() => Promise.resolve());
    const send = vi.fn(() => {
      attempts += 1;
      return Promise.resolve(attempts === 1
        ? { retryable: true, delivery: "rate_limited" }
        : { retryable: false, delivery: "delivered" });
    });
    const flush = () => flushTempVipOutboxEvents([event()], {
      writeEventLog: () => Promise.resolve(),
      acknowledge,
      announceExpiry: (outboxEvent) => sendTempVipExpiryAnnouncement(outboxEvent, {
        now: () => Date.parse(EXPIRES_AT),
        isEnabled: () => Promise.resolve(true),
        language: () => Promise.resolve("en" as const),
        send,
      }),
    });

    await flush();
    expect(acknowledge).not.toHaveBeenCalled();
    await flush();

    expect(send).toHaveBeenCalledTimes(2);
    expect(acknowledge).toHaveBeenCalledWith(["outbox-expired"]);
  });

  it("does not acknowledge an event from a concurrent flush while its send is pending", async () => {
    const channelId = `vip-expiry-concurrent-${String(++serial)}`;
    await runInDurableObject(namespace.get(namespace.idFromName(channelId)), async (_instance, state) => {
      const claimStorage = state.storage as unknown as ClaimStorage;
      let markSendStarted: (() => void) | undefined;
      const sendStarted = new Promise<void>((resolve) => { markSendStarted = resolve; });
      let finishFirstSend: (() => Promise<void>) | undefined;
      let attempts = 0;
      const postedKeys: string[] = [];
      const currentEvent = event();
      const pendingIds = new Set([currentEvent.eventId]);
      const send = vi.fn(async (_text: string, key: string) => {
        const claim = await claimModuleAlarmSend(claimStorage, key, Date.parse(BASE_NOW), undefined, { automated: false });
        if (claim !== true) return { retryable: false, delivery: "ambiguous" };
        attempts += 1;
        if (attempts === 1) {
          markSendStarted?.();
          return await new Promise<{ retryable: boolean; delivery: string }>((resolve) => {
            finishFirstSend = async () => {
              await finishModuleAlarmSend(claimStorage, key, "rejected", Date.parse(BASE_NOW));
              resolve({ retryable: true, delivery: "rate_limited" });
            };
          });
        }
        postedKeys.push(key);
        await finishModuleAlarmSend(claimStorage, key, "sent", Date.parse(BASE_NOW));
        return { retryable: false, delivery: "delivered" };
      });
      const acknowledge = vi.fn((eventIds: readonly string[]) => {
        for (const eventId of eventIds) pendingIds.delete(eventId);
        return Promise.resolve();
      });
      const announce = (outboxEvent: TempVipOutboxEvent) => sendTempVipExpiryAnnouncement(outboxEvent, {
        now: () => Date.parse(BASE_NOW),
        isEnabled: () => Promise.resolve(true),
        language: () => Promise.resolve("en" as const),
        send,
      });
      let eventLogWrites = 0;
      const flush = () => flushTempVipOutboxEvents(pendingIds.has(currentEvent.eventId) ? [currentEvent] : [], {
        writeEventLog: () => {
          eventLogWrites += 1;
          return Promise.resolve();
        },
        acknowledge,
        announceExpiry: announce,
      });

      const first = flush();
      await sendStarted;
      const second = flush();
      await Promise.resolve();

      expect(eventLogWrites).toBe(2);
      expect(send).toHaveBeenCalledTimes(1);
      expect(acknowledge).not.toHaveBeenCalled();
      await finishFirstSend?.();
      await Promise.all([first, second]);

      expect(acknowledge).not.toHaveBeenCalled();
      expect(pendingIds.has(currentEvent.eventId)).toBe(true);
      await flush();

      expect(send).toHaveBeenCalledTimes(2);
      expect(acknowledge).toHaveBeenCalledWith(["outbox-expired"]);
      expect(postedKeys).toEqual([`temp-vip-expired:viewer_742:${EXPIRES_AT}`]);
      expect(pendingIds.has(currentEvent.eventId)).toBe(false);
    });
  });

  it("rechecks the setting before send and uses the login when display name is empty", async () => {
    let enabled = true;
    let posted = false;
    const send = vi.fn(async (_text: string, _key: string, stillValid: () => Promise<boolean>) => {
      enabled = false;
      if (await stillValid()) posted = true;
      return { retryable: false, delivery: "not_attempted" };
    });

    await expect(sendTempVipExpiryAnnouncement(event({
      detail: { ...event().detail, displayName: "" },
    }), {
      now: () => Date.parse(EXPIRES_AT),
      isEnabled: () => Promise.resolve(enabled),
      language: () => Promise.resolve("de" as const),
      send,
    })).resolves.toBe("done");

    expect(send).toHaveBeenCalledWith(
      "pixel_viewer ist jetzt kein VIP mehr, die Zeit ist abgelaufen.",
      `temp-vip-expired:viewer_742:${EXPIRES_AT}`,
      expect.any(Function),
    );
    expect(posted).toBe(false);
  });

  it("does not post or retain an early end for announcement", async () => {
    const send = vi.fn();
    const acknowledge = vi.fn(() => Promise.resolve());

    await flushTempVipOutboxEvents([event({ detail: { ...event().detail, reason: "ended_early" } })], {
      writeEventLog: () => Promise.resolve(),
      acknowledge,
      announceExpiry: (outboxEvent) => sendTempVipExpiryAnnouncement(outboxEvent, {
        now: () => Date.parse(EXPIRES_AT),
        isEnabled: () => Promise.resolve(true),
        language: () => Promise.resolve("de" as const),
        send,
      }),
    });

    expect(send).not.toHaveBeenCalled();
    expect(acknowledge).toHaveBeenCalledWith(["outbox-expired"]);
  });

  it("drops an expiry announcement after ten minutes", async () => {
    const send = vi.fn();
    const acknowledge = vi.fn(() => Promise.resolve());

    await flushTempVipOutboxEvents([event()], {
      writeEventLog: () => Promise.resolve(),
      acknowledge,
      announceExpiry: (outboxEvent) => sendTempVipExpiryAnnouncement(outboxEvent, {
        now: () => Date.parse(EXPIRES_AT) + 10 * 60_000 + 1,
        isEnabled: () => Promise.resolve(true),
        language: () => Promise.resolve("en" as const),
        send,
      }),
    });

    expect(send).not.toHaveBeenCalled();
    expect(acknowledge).toHaveBeenCalledWith(["outbox-expired"]);
  });
});
