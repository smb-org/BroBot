import { afterEach, describe, expect, it, vi } from "vitest";

import type { ModuleAlarmContext, ModuleEvent, ModuleExecutionContext } from "../../src/modules/contract";
import { discordSettingsSchema } from "../../src/modules/discord/contracts";
import {
  DISCORD_ANNOUNCEMENT_STATUS_KEY,
  handleDiscordAnnouncementAlarm,
} from "../../src/modules/discord/announcement";
import { discordModule } from "../../src/modules/discord";

const CHANNEL_ID = "fictional-channel";
const GUILD_ID = "990000000000000101";
const ANNOUNCEMENT_CHANNEL_ID = "990000000000000111";
const ROLE_ID = "990000000000000112";
const STREAM_ID = "990000000000000121";

const settings = discordSettingsSchema.parse({
  chatHintEnabled: true,
  announcementEnabled: true,
  announcementChannelId: ANNOUNCEMENT_CHANNEL_ID,
  announcementPingRoleId: ROLE_ID,
  announcementText: "{discord.channel_name}: {title} · {game} {discord.stream_url} @everyone",
});

const makeDatabase = (options: {
  connection?: { channelId: string; guildId: string; connectedAt: string; connectedBy: string } | null;
  settings?: unknown;
  displayName?: string;
} = {}) => ({
  prepare(query: string) {
    const statement = {
      bind() { return statement; },
      first<T>(): Promise<T | null> {
        if (query.includes("FROM discord_guilds")) {
          return Promise.resolve((options.connection === undefined ? {
            channelId: CHANNEL_ID, guildId: GUILD_ID, connectedAt: "2026-12-01T10:00:00.000Z", connectedBy: "fictional-manager",
          } : options.connection) as T | null);
        }
        if (query.includes("FROM channel_modules")) {
          return Promise.resolve({ enabled: 1, settings: JSON.stringify(options.settings ?? settings) } as T);
        }
        if (query.includes("FROM channels")) return Promise.resolve({ displayName: options.displayName ?? "Lantern Harbor" } as T);
        return Promise.resolve(null);
      },
    };
    return statement;
  },
});

const createContext = (options: {
  connection?: { channelId: string; guildId: string; connectedAt: string; connectedBy: string } | null;
  settings?: unknown;
  displayName?: string;
  renderTemplate?: ModuleAlarmContext["renderTemplate"];
} = {}) => {
  const values = new Map<string, unknown>();
  const scheduled: Array<{ key: string; deadline: number }> = [];
  const diagnostics: unknown[] = [];
  const fetcher = vi.fn<typeof fetch>(() => Promise.resolve(Response.json({ id: "990000000000000131" })));
  const context = {
    DB: makeDatabase(options) as unknown as D1Database,
    channelId: CHANNEL_ID,
    environment: {
      APP_ENV: "local",
      DISCORD_API_BASE: "http://127.0.0.1:8792/api/v10",
      DISCORD_CLIENT_ID: "fictional-client",
      DISCORD_CLIENT_SECRET: "fictional-secret",
      DISCORD_BOT_TOKEN: "fictional-bot-token",
    },
    storage: {
      get: (key: string) => Promise.resolve(values.get(key)),
      put: (key: string, value: unknown) => { values.set(key, value); return Promise.resolve(); },
      delete: (key: string) => Promise.resolve(values.delete(key)),
    },
    renderTemplate: options.renderTemplate ?? ((text: string, moduleValues: Readonly<Record<string, string | number>>) => Promise.resolve({
      text: text
        .replaceAll("{title}", "Harbor after dark")
        .replaceAll("{game}", "Stardew Valley")
        .replaceAll("{discord.channel_name}", String(moduleValues["discord.channel_name"] ?? ""))
        .replaceAll("{discord.stream_url}", String(moduleValues["discord.stream_url"] ?? "")),
    })),
    schedule: (key: string, deadline: number) => { scheduled.push({ key, deadline }); return Promise.resolve(); },
    writeDiagnostics: (_triggerId: string, records: readonly unknown[]) => { diagnostics.push(...records); return Promise.resolve(); },
    channelLanguage: () => Promise.resolve("en" as const),
  } as unknown as ModuleAlarmContext;
  return { context, values, scheduled, diagnostics, fetcher };
};

const onlineEvent = (overrides: Partial<ModuleEvent> = {}): ModuleEvent => ({
  channelId: CHANNEL_ID,
  subscriptionType: "stream.online",
  triggerId: "fictional-eventsub-trigger",
  payload: {
    id: STREAM_ID,
    broadcaster_user_id: "990000000000000141",
    broadcaster_user_login: "lanternharbor",
    broadcaster_user_name: "Lantern Harbor",
    type: "live",
    started_at: "2026-12-06T09:00:00Z",
  },
  settings,
  receivedAt: "2026-12-06T09:00:00.000Z",
  actor: null,
  chatStatus: null,
  ...overrides,
});

const scheduledEvent = async (
  context: ReturnType<typeof createContext>["context"],
  event = onlineEvent(),
): Promise<string> => {
  await discordModule.handleEvent?.(event as never, {
    DB: context.DB,
    environment: context.environment,
    storage: context.storage,
    scheduleAlarm: async (handlerKey: string, alarmKey: string, deadline: number) => {
      expect(handlerKey).toBe("announcement");
      await context.schedule(alarmKey, deadline, undefined, null, undefined, undefined, handlerKey);
    },
  } as unknown as ModuleExecutionContext);
  return `announcement:${typeof event.payload.id === "string" ? event.payload.id : event.triggerId}`;
};

const requestBody = (call: Parameters<typeof fetch> | undefined): string => {
  const body = call?.[1]?.body;
  if (typeof body !== "string") throw new Error("Expected a string request body.");
  return body;
};

const runAlarm = async (
  context: ModuleAlarmContext,
  key: string,
): Promise<unknown> => await handleDiscordAnnouncementAlarm(context, key);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Discord go-live announcement alarm", () => {
  it("schedules off-path work, renders stream details, and restricts mentions to the selected role", async () => {
    const harness = createContext();
    harness.fetcher.mockImplementation(async () => {
      expect(await harness.context.storage.get(DISCORD_ANNOUNCEMENT_STATUS_KEY)).toMatchObject({
        latest: { status: "sending", streamId: STREAM_ID },
      });
      return Response.json({ id: "990000000000000131" });
    });
    vi.stubGlobal("fetch", harness.fetcher);
    const key = await scheduledEvent(harness.context);

    expect(harness.fetcher).not.toHaveBeenCalled();
    await runAlarm(harness.context, key);

    const post = harness.fetcher.mock.calls[0];
    expect(post?.[0]).toEqual(new URL(`http://127.0.0.1:8792/api/v10/channels/${ANNOUNCEMENT_CHANNEL_ID}/messages`));
    expect(post?.[1]).toMatchObject({ method: "POST" });
    expect(JSON.parse(requestBody(post))).toEqual({
      content: `<@&${ROLE_ID}> Lantern Harbor: Harbor after dark · Stardew Valley https://twitch.tv/lanternharbor @everyone`,
      allowed_mentions: { parse: [], roles: [ROLE_ID] },
    });
    expect(await harness.context.storage.get(DISCORD_ANNOUNCEMENT_STATUS_KEY)).toMatchObject({
      lastAnnouncement: { streamId: STREAM_ID },
      latest: { status: "sent" },
    });
  });

  it("skips a redelivered stream and a different stream inside the ten-minute cooldown", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-06T09:00:00.000Z"));
    const harness = createContext();
    vi.stubGlobal("fetch", harness.fetcher);
    const key = await scheduledEvent(harness.context);
    await runAlarm(harness.context, key);
    await scheduledEvent(harness.context, onlineEvent({ triggerId: "fictional-redelivery" }));
    await runAlarm(harness.context, key);
    const secondKey = await scheduledEvent(harness.context, onlineEvent({
      triggerId: "fictional-second-stream",
      payload: { id: "990000000000000122", broadcaster_user_login: "lanternharbor" },
    }));
    await runAlarm(harness.context, secondKey);

    expect(harness.fetcher).toHaveBeenCalledTimes(1);
    expect(await harness.context.storage.get(DISCORD_ANNOUNCEMENT_STATUS_KEY)).toMatchObject({ latest: { status: "skipped", reason: "cooldown" } });
  });

  it("posts with empty stream variables when the Helix template lookup fails", async () => {
    const renderTemplate = vi.fn<NonNullable<ModuleAlarmContext["renderTemplate"]>>().mockRejectedValue(new Error("Helix unavailable"));
    const harness = createContext({ renderTemplate });
    vi.stubGlobal("fetch", harness.fetcher);
    const key = await scheduledEvent(harness.context);

    await runAlarm(harness.context, key);

    const body = JSON.parse(requestBody(harness.fetcher.mock.calls[0])) as { content: string };
    expect(body.content).toContain("Lantern Harbor:  ·  https://twitch.tv/lanternharbor");
    expect(harness.fetcher).toHaveBeenCalledTimes(1);
  });

  it("does not mention a role when none is selected and caps expanded content without splitting Unicode", async () => {
    const noRoleSettings = discordSettingsSchema.parse({
      ...settings,
      announcementPingRoleId: null,
      announcementText: "{title}",
    });
    const renderTemplate = vi.fn<NonNullable<ModuleAlarmContext["renderTemplate"]>>().mockResolvedValue({ text: "😀".repeat(1_500) });
    const harness = createContext({ settings: noRoleSettings, renderTemplate });
    vi.stubGlobal("fetch", harness.fetcher);
    const key = await scheduledEvent(harness.context, onlineEvent({ settings: noRoleSettings }));

    await runAlarm(harness.context, key);

    const body = JSON.parse(requestBody(harness.fetcher.mock.calls[0])) as { content: string; allowed_mentions: { parse: string[]; roles: string[] } };
    expect(body.content.length).toBe(2_000);
    expect(body.content.endsWith("\uD83D")).toBe(false);
    expect(body.allowed_mentions).toEqual({ parse: [], roles: [] });
  });

  it("bounds Discord Retry-After and retries the same claimed occurrence", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-06T09:00:00.000Z"));
    const harness = createContext();
    harness.fetcher
      .mockResolvedValueOnce(Response.json(
        { message: "You are being rate limited.", retry_after: 86_400.5, global: false },
        { status: 429, headers: { "Retry-After": "86401" } },
      ))
      .mockResolvedValueOnce(Response.json({ id: "990000000000000131" }));
    vi.stubGlobal("fetch", harness.fetcher);
    const key = await scheduledEvent(harness.context);

    await expect(runAlarm(harness.context, key)).resolves.toBe("retain");
    const retry = harness.scheduled.at(-1);
    expect(retry?.deadline).toBe(Date.now() + 5 * 60_000);
    expect(await harness.context.storage.get(DISCORD_ANNOUNCEMENT_STATUS_KEY)).toMatchObject({ latest: { status: "retrying" } });
    vi.setSystemTime(retry?.deadline ?? Date.now());
    await runAlarm(harness.context, key);

    expect(harness.fetcher).toHaveBeenCalledTimes(2);
  });

  it("records a forbidden post once and does not retry or throw", async () => {
    const harness = createContext();
    harness.fetcher.mockResolvedValue(Response.json({ message: "Missing Permissions" }, { status: 403 }));
    vi.stubGlobal("fetch", harness.fetcher);
    const key = await scheduledEvent(harness.context);

    await expect(runAlarm(harness.context, key)).resolves.toBeUndefined();
    await expect(runAlarm(harness.context, key)).resolves.toBeUndefined();

    expect(harness.fetcher).toHaveBeenCalledTimes(1);
    expect(harness.diagnostics).toHaveLength(1);
    expect(await harness.context.storage.get(DISCORD_ANNOUNCEMENT_STATUS_KEY)).toMatchObject({
      latest: { status: "failed", reason: "permissions_missing" },
    });
  });

  it("records an unknown channel as terminal once", async () => {
    const harness = createContext();
    harness.fetcher.mockResolvedValue(Response.json({ message: "Unknown Channel" }, { status: 404 }));
    vi.stubGlobal("fetch", harness.fetcher);
    const key = await scheduledEvent(harness.context);

    await runAlarm(harness.context, key);
    await runAlarm(harness.context, key);

    expect(harness.fetcher).toHaveBeenCalledTimes(1);
    expect(harness.diagnostics).toHaveLength(1);
    expect(await harness.context.storage.get(DISCORD_ANNOUNCEMENT_STATUS_KEY)).toMatchObject({
      latest: { status: "failed", reason: "channel_missing" },
    });
  });

  it("validates channel and ping-role snowflakes and rejects enabling without a channel", () => {
    expect(discordSettingsSchema.safeParse({
      ...settings,
      announcementChannelId: "fictional-channel-id",
    }).success).toBe(false);
    expect(discordSettingsSchema.safeParse({
      ...settings,
      announcementPingRoleId: "fictional-role-id",
    }).success).toBe(false);
    const enabledWithoutChannel = discordSettingsSchema.parse({ ...settings, announcementChannelId: null });
    expect(discordModule.validateSettings?.(enabledWithoutChannel)).toBe("discord_announcement_channel_required");
  });

  it("makes no outbound fetch when Discord is unconfigured or the server is not connected", async () => {
    const unconfigured = createContext();
    const unconfiguredContext = {
      ...unconfigured.context,
      environment: { DISCORD_CLIENT_ID: "", DISCORD_CLIENT_SECRET: "", DISCORD_BOT_TOKEN: "" },
    } as unknown as ModuleAlarmContext;
    const unconfiguredKey = await scheduledEvent(unconfiguredContext);
    vi.stubGlobal("fetch", unconfigured.fetcher);
    await runAlarm(unconfiguredContext, unconfiguredKey);

    const disconnected = createContext({ connection: null });
    vi.stubGlobal("fetch", disconnected.fetcher);
    await scheduledEvent(disconnected.context);

    expect(unconfigured.fetcher).not.toHaveBeenCalled();
    expect(unconfigured.scheduled).toHaveLength(0);
    expect(disconnected.fetcher).not.toHaveBeenCalled();
    expect(disconnected.scheduled).toHaveLength(0);
  });
});
