import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getAdSchedule, snoozeNextAd } from "../../src/modules/ads/adapters/ad-schedule";
import { getAppAccessToken } from "../../src/worker/app-token";
import { helixRequest } from "../../src/worker/twitch/helix";
import { encryptJson, parseKeyRing } from "../../src/worker/auth/crypto";
import { insertAppAccessToken } from "./fixtures";
import { TestD1Database } from "./test-d1";

const encryptionKeys = JSON.stringify({
  active: { id: "schedule-key", key: Buffer.from(new Uint8Array(32).fill(8)).toString("base64url") },
  retired: [],
});

describe("Twitch ad schedule", () => {
  let database: TestD1Database;
  let appTokenCiphertext: string;

  beforeEach(async () => {
    database = new TestD1Database();
    appTokenCiphertext = await encryptJson({ token: "app-token" }, parseKeyRing(encryptionKeys));
    await insertAppAccessToken(
      database,
      appTokenCiphertext,
      "2099-09-21T00:00:00.000Z",
      "2026-09-20T00:00:00.000Z",
      "2026-09-20T00:00:00.000Z",
    );
  });

  afterEach(() => { database.close(); vi.restoreAllMocks(); });

  const environment = () => ({
    DB: database as unknown as D1Database,
    TWITCH_CLIENT_ID: "client-id",
    TWITCH_CLIENT_SECRET: "client-secret",
    TOKEN_ENCRYPTION_KEYS: encryptionKeys,
  } as unknown as Env);

  it("reads numbers as numbers and uses the app token", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      data: [{
        next_ad_at: "2026-09-21T12:00:00Z",
        duration: 60,
        last_ad_at: "2026-09-21T11:00:00Z",
        preroll_free_time: 120,
        snooze_count: 2,
        snooze_refresh_at: "2026-09-21T11:30:00Z",
      }],
    }), { status: 200 }));

    await expect(getAdSchedule(environment(), "kanal-a", "2026-09-21T11:00:00.000Z", getAppAccessToken, helixRequest, fetcher)).resolves.toEqual({
      fetched: true,
      reason: null,
      detail: { status: 200, twitchMessage: null },
      schedule: {
        nextAdAt: "2026-09-21T12:00:00Z",
        duration: 60,
        lastAdAt: "2026-09-21T11:00:00Z",
        prerollFreeTime: 120,
        snoozeCount: 2,
        snoozeRefreshAt: "2026-09-21T11:30:00Z",
      },
    });
    expect(fetcher).toHaveBeenCalledWith(
      "https://api.twitch.tv/helix/channels/ads?broadcaster_id=kanal-a",
      expect.objectContaining({
        headers: {
          "Client-ID": "client-id",
          Authorization: "Bearer app-token",
        },
      }),
    );
  });

  it("parses numeric strings as defensively as numbers", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      data: [{
        next_ad_at: "",
        duration: "60",
        last_ad_at: null,
        preroll_free_time: "120",
        snooze_count: "2",
        snooze_refresh_at: "",
      }],
    }), { status: 200 }));

    await expect(getAdSchedule(environment(), "kanal-a", "2026-09-21T11:00:00.000Z", getAppAccessToken, helixRequest, fetcher)).resolves.toMatchObject({
      fetched: true,
      schedule: {
        nextAdAt: null,
        duration: 60,
        lastAdAt: null,
        prerollFreeTime: 120,
        snoozeCount: 2,
        snoozeRefreshAt: null,
      },
    });
  });

  it("returns an empty schedule as a successful normal case", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ data: [{}] }), { status: 200 }));

    await expect(getAdSchedule(environment(), "kanal-a", "2026-09-21T11:00:00.000Z", getAppAccessToken, helixRequest, fetcher)).resolves.toMatchObject({
      fetched: true,
      reason: null,
      schedule: {
        nextAdAt: null,
        duration: null,
        lastAdAt: null,
        prerollFreeTime: null,
        snoozeCount: null,
        snoozeRefreshAt: null,
      },
    });
  });

  it.each([
    [429, "rate_limited"],
    [401, "unauthorized"],
  ])("returns HTTP %s as its own machine-readable outcome", async (status, reason) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(
      JSON.stringify({ message: "Twitch-Antwort" }),
      { status },
    ));

    await expect(getAdSchedule(environment(), "kanal-a", "2026-09-21T11:00:00.000Z", getAppAccessToken, helixRequest, fetcher)).resolves.toEqual({
      fetched: false,
      reason,
      detail: { status, twitchMessage: "Twitch-Antwort" },
      schedule: null,
    });
  });

  it("classifies a Twitch 401 for the ad read scope as missing scope", async () => {
    const message = "Missing required scope: channel:read:ads";
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(
      JSON.stringify({ message }),
      { status: 401 },
    ));

    await expect(getAdSchedule(environment(), "kanal-a", "2026-09-21T11:00:00.000Z", getAppAccessToken, helixRequest, fetcher)).resolves.toEqual({
      fetched: false,
      reason: "scope_missing",
      detail: { status: 401, twitchMessage: message },
      schedule: null,
    });
  });

  it.each([
    ["Retry-After", "90"],
    ["Ratelimit-Reset", "1800000090"],
  ])("preserves the Twitch 429 %s timestamp in schedule details", async (header, value) => {
    const now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(
      JSON.stringify({ message: "Too Many Requests" }),
      { status: 429, headers: { [header]: value } },
    ));

    await expect(getAdSchedule(environment(), "kanal-a", "2026-09-21T11:00:00.000Z", getAppAccessToken, helixRequest, fetcher)).resolves.toEqual({
      fetched: false,
      reason: "rate_limited",
      detail: { status: 429, twitchMessage: "Too Many Requests", retryAfter: now + 90_000 },
      schedule: null,
    });
  });

  it("preserves Retry-After for a retryable 503 schedule failure", async () => {
    const now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(
      JSON.stringify({ message: "Service Unavailable" }),
      { status: 503, headers: { "Retry-After": "30" } },
    ));

    await expect(getAdSchedule(environment(), "kanal-a", "2026-09-21T11:00:00.000Z", getAppAccessToken, helixRequest, fetcher)).resolves.toEqual({
      fetched: false,
      reason: "http_503",
      detail: { status: 503, twitchMessage: "Service Unavailable", retryAfter: now + 30_000 },
      schedule: null,
    });
  });

  it.each([
    ["oversized seconds", "2147483647", 1_800_000_000_000 + 2_147_483_647_000],
    ["far-future HTTP-date", "Fri, 01 Jan 2100 00:00:00 GMT", Date.parse("Fri, 01 Jan 2100 00:00:00 GMT")],
  ] as const)("forwards a %s Retry-After timestamp for the dispatcher to bound", async (_label, value, retryAfter) => {
    const now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(
      JSON.stringify({ message: "Service Unavailable" }),
      { status: 503, headers: { "Retry-After": value } },
    ));

    await expect(getAdSchedule(environment(), "kanal-a", "2026-09-21T11:00:00.000Z", getAppAccessToken, helixRequest, fetcher)).resolves.toMatchObject({
      fetched: false,
      reason: "http_503",
      detail: { status: 503, retryAfter },
    });
  });

  it("leaves a negative Retry-After as a past timestamp for the dispatcher to ignore", async () => {
    const now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(
      JSON.stringify({ message: "Service Unavailable" }),
      { status: 503, headers: { "Retry-After": "-1" } },
    ));

    const result = await getAdSchedule(environment(), "kanal-a", "2026-09-21T11:00:00.000Z", getAppAccessToken, helixRequest, fetcher);

    const retryAfter = result.detail.retryAfter;
    expect(typeof retryAfter !== "number" || retryAfter < now).toBe(true);
  });

  it("ignores an invalid Retry-After header", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(
      JSON.stringify({ message: "Service Unavailable" }),
      { status: 503, headers: { "Retry-After": "not-a-date" } },
    ));

    const result = await getAdSchedule(environment(), "kanal-a", "2026-09-21T11:00:00.000Z", getAppAccessToken, helixRequest, fetcher);

    expect(result.detail).not.toHaveProperty("retryAfter");
  });

  it("snoozes the next ad with the app token and returns the new schedule", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      data: [{
        next_ad_at: "2026-09-21T12:05:00Z",
        duration: 60,
        last_ad_at: "2026-09-21T11:00:00Z",
        preroll_free_time: 120,
        snooze_count: 1,
        snooze_refresh_at: "2026-09-21T11:30:00Z",
      }],
    }), { status: 200 }));

    await expect(snoozeNextAd(environment(), "kanal-a", "2026-09-21T11:00:00.000Z", getAppAccessToken, () => Promise.resolve(true), helixRequest, fetcher)).resolves.toEqual({
      snoozed: true,
      reason: null,
      detail: { status: 200, twitchMessage: null },
      schedule: {
        nextAdAt: "2026-09-21T12:05:00Z",
        duration: 60,
        lastAdAt: "2026-09-21T11:00:00Z",
        prerollFreeTime: 120,
        snoozeCount: 1,
        snoozeRefreshAt: "2026-09-21T11:30:00Z",
      },
    });
    expect(fetcher).toHaveBeenCalledWith(
      "https://api.twitch.tv/helix/channels/ads/schedule/snooze?broadcaster_id=kanal-a",
      expect.objectContaining({
        method: "POST",
        headers: {
          "Client-ID": "client-id",
          Authorization: "Bearer app-token",
        },
      }),
    );
  });

  it("returns a rate limit as its own snooze outcome", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(
      JSON.stringify({ message: "Twitch-Antwort" }),
      { status: 429, headers: { "Ratelimit-Remaining": "0" } },
    ));

    await expect(snoozeNextAd(environment(), "kanal-a", "2026-09-21T11:00:00.000Z", getAppAccessToken, () => Promise.resolve(true), helixRequest, fetcher)).resolves.toEqual({
      snoozed: false,
      reason: "rate_limited",
      detail: { status: 429, twitchMessage: "Twitch-Antwort" },
      schedule: null,
    });
  });

  it("detects missing channel:manage:ads consent from the Twitch response", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(
      JSON.stringify({ message: "Missing required scope: channel:manage:ads" }),
      { status: 401 },
    ));

    await expect(snoozeNextAd(environment(), "kanal-a", "2026-09-21T11:00:00.000Z", getAppAccessToken, () => Promise.resolve(true), helixRequest, fetcher)).resolves.toEqual({
      snoozed: false,
      reason: "scope_missing",
      detail: { status: 401, twitchMessage: "Missing required scope: channel:manage:ads" },
      schedule: null,
    });
  });
});
