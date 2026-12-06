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
} = {}) => {
  let connection = options.connection === undefined ? {
    channelId: CHANNEL_ID, guildId: GUILD_ID, connectedAt: "2026-12-01T10:00:00.000Z", connectedBy: "fictional-manager",
  } : options.connection;
  let currentSettings: unknown = options.settings ?? settings;
  let settingsReadFailures = 0;
  return {
    prepare(query: string) {
      const statement = {
        bind() { return statement; },
        first<T>(): Promise<T | null> {
          if (query.includes("FROM discord_guilds")) return Promise.resolve(connection as T | null);
          if (query.includes("FROM channel_modules")) {
            if (settingsReadFailures > 0) {
              settingsReadFailures -= 1;
              return Promise.reject(new Error("Settings storage unavailable."));
            }
            return Promise.resolve({ enabled: 1, settings: JSON.stringify(currentSettings) } as T);
          }
          if (query.includes("FROM channels")) return Promise.resolve({ displayName: options.displayName ?? "Lantern Harbor" } as T);
          return Promise.resolve(null);
        },
      };
      return statement;
    },
    setSettings(value: unknown) { currentSettings = value; },
    setConnection(value: { channelId: string; guildId: string; connectedAt: string; connectedBy: string } | null) { connection = value; },
    failNextSettingsRead() { settingsReadFailures += 1; },
  };
};

const createContext = (options: {
  connection?: { channelId: string; guildId: string; connectedAt: string; connectedBy: string } | null;
  settings?: unknown;
  displayName?: string;
  renderTemplate?: ModuleAlarmContext["renderTemplate"];
  channels?: Array<{ id: string; name: string; type: number }>;
  roles?: Array<{ id: string; name: string; position: number; permissions: string; managed: boolean }>;
  failSentStatusWrite?: number;
} = {}) => {
  const values = new Map<string, unknown>();
  const scheduled: Array<{ key: string; deadline: number }> = [];
  const diagnostics: unknown[] = [];
  const postResponses: Array<Response | Error> = [];
  let sentStatusWriteFailures = options.failSentStatusWrite ?? 0;
  let sendingStatusWriteHook: (() => void) | undefined;
  let mutationOwner = "fictional-discord-mutation";
  const database = makeDatabase(options);
  const fetcher = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (init?.method === "POST") {
      const response = postResponses.shift() ?? Response.json({ id: "990000000000000131" });
      if (response instanceof Error) return Promise.reject(response);
      return Promise.resolve(response);
    }
    if (url.pathname.endsWith("/channels")) {
      return Promise.resolve(Response.json(options.channels ?? [{ id: ANNOUNCEMENT_CHANNEL_ID, name: "live-announcements", type: 0 }]));
    }
    if (url.pathname.endsWith("/roles")) {
      return Promise.resolve(Response.json(options.roles ?? [{ id: ROLE_ID, name: "Harbor VIP", position: 2, permissions: "0", managed: false }]));
    }
    return Promise.resolve(Response.json({ id: "990000000000000131" }));
  });
  const context = {
    DB: database as unknown as D1Database,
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
      put: (key: string, value: unknown) => {
        const status = value as { latest?: { status?: string } };
        if (key === DISCORD_ANNOUNCEMENT_STATUS_KEY && status.latest?.status === "sent" && sentStatusWriteFailures > 0) {
          sentStatusWriteFailures -= 1;
          return Promise.reject(new Error("Status storage unavailable."));
        }
        values.set(key, value);
        if (key === DISCORD_ANNOUNCEMENT_STATUS_KEY && status.latest?.status === "sending") sendingStatusWriteHook?.();
        return Promise.resolve();
      },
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
    beginDiscordReconcileMutation: () => Promise.resolve("fictional-discord-mutation"),
    ownsDiscordReconcileMutation: (token: string) => Promise.resolve(token === mutationOwner),
    endDiscordReconcileMutation: () => Promise.resolve(),
    writeDiagnostics: (_triggerId: string, records: readonly unknown[]) => { diagnostics.push(...records); return Promise.resolve(); },
    channelLanguage: () => Promise.resolve("en" as const),
  } as unknown as ModuleAlarmContext;
  return {
    context, values, scheduled, diagnostics, fetcher, postResponses,
    setSettings: (value: unknown) => { database.setSettings(value); },
    setConnection: (value: { channelId: string; guildId: string; connectedAt: string; connectedBy: string } | null) => { database.setConnection(value); },
    failNextSettingsRead: () => { database.failNextSettingsRead(); },
    onSendingStatusWrite: (hook: () => void) => { sendingStatusWriteHook = hook; },
    takeMutationBarrier: () => { mutationOwner = "fictional-manager-mutation"; },
  };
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

const postCalls = (harness: ReturnType<typeof createContext>): Parameters<typeof fetch>[] =>
  harness.fetcher.mock.calls.filter(([, init]) => init?.method === "POST");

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
    vi.stubGlobal("fetch", harness.fetcher);
    const key = await scheduledEvent(harness.context);

    expect(harness.fetcher).not.toHaveBeenCalled();
    await runAlarm(harness.context, key);

    const post = postCalls(harness)[0];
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

    expect(postCalls(harness)).toHaveLength(1);
    expect(await harness.context.storage.get(DISCORD_ANNOUNCEMENT_STATUS_KEY)).toMatchObject({ latest: { status: "skipped", reason: "cooldown" } });
  });

  it("posts with empty stream variables when the Helix template lookup fails", async () => {
    const renderTemplate = vi.fn<NonNullable<ModuleAlarmContext["renderTemplate"]>>().mockRejectedValue(new Error("Helix unavailable"));
    const harness = createContext({ renderTemplate });
    vi.stubGlobal("fetch", harness.fetcher);
    const key = await scheduledEvent(harness.context);

    await runAlarm(harness.context, key);

    const body = JSON.parse(requestBody(postCalls(harness)[0])) as { content: string };
    expect(body.content).toContain("Lantern Harbor:  ·  https://twitch.tv/lanternharbor");
    expect(postCalls(harness)).toHaveLength(1);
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

    const body = JSON.parse(requestBody(postCalls(harness)[0])) as { content: string; allowed_mentions: { parse: string[]; roles: string[] } };
    expect(body.content.length).toBe(2_000);
    expect(body.content.endsWith("\uD83D")).toBe(false);
    expect(body.allowed_mentions).toEqual({ parse: [], roles: [] });
  });

  it("rejects destinations outside the connected guild before posting", async () => {
    const foreignChannelSettings = discordSettingsSchema.parse({
      ...settings,
      announcementChannelId: "990000000000000199",
      announcementPingRoleId: null,
    });
    const foreignChannel = createContext({ settings: foreignChannelSettings });
    vi.stubGlobal("fetch", foreignChannel.fetcher);
    const foreignChannelKey = await scheduledEvent(foreignChannel.context, onlineEvent({ settings: foreignChannelSettings }));
    await runAlarm(foreignChannel.context, foreignChannelKey);
    expect(postCalls(foreignChannel)).toHaveLength(0);
    expect(await foreignChannel.context.storage.get(DISCORD_ANNOUNCEMENT_STATUS_KEY)).toMatchObject({
      latest: { status: "failed", reason: "channel_missing" },
    });

    const foreignRoleSettings = discordSettingsSchema.parse({
      ...settings,
      announcementPingRoleId: "990000000000000198",
    });
    const foreignRole = createContext({ settings: foreignRoleSettings });
    vi.stubGlobal("fetch", foreignRole.fetcher);
    const foreignRoleKey = await scheduledEvent(foreignRole.context, onlineEvent({ settings: foreignRoleSettings }));
    await runAlarm(foreignRole.context, foreignRoleKey);
    expect(postCalls(foreignRole)).toHaveLength(0);
    expect(await foreignRole.context.storage.get(DISCORD_ANNOUNCEMENT_STATUS_KEY)).toMatchObject({
      latest: { status: "failed", reason: "role_missing" },
    });
  });

  it("does not post if announcements are disabled during the Helix lookup", async () => {
    const renderTemplate = vi.fn<NonNullable<ModuleAlarmContext["renderTemplate"]>>((template) => {
      harness.setSettings({ ...settings, announcementEnabled: false });
      return Promise.resolve({ text: template });
    });
    const harness = createContext({ renderTemplate });
    vi.stubGlobal("fetch", harness.fetcher);
    const key = await scheduledEvent(harness.context);

    await runAlarm(harness.context, key);

    expect(postCalls(harness)).toHaveLength(0);
  });

  it("skips without posting when another mutation takes over after the sending status write", async () => {
    const harness = createContext();
    harness.onSendingStatusWrite(() => {
      harness.takeMutationBarrier();
    });
    vi.stubGlobal("fetch", harness.fetcher);
    const key = await scheduledEvent(harness.context);

    await runAlarm(harness.context, key);

    expect(postCalls(harness)).toHaveLength(0);
    expect(await harness.context.storage.get(DISCORD_ANNOUNCEMENT_STATUS_KEY)).toMatchObject({
      terminalOperations: { [STREAM_ID]: "skipped" },
      latest: { status: "skipped", reason: "settings_changed" },
    });
    expect(harness.scheduled).toHaveLength(1);
  });

  it("rechecks settings immediately before posting after the sending status write", async () => {
    const harness = createContext();
    harness.onSendingStatusWrite(() => {
      harness.setSettings({ ...settings, announcementEnabled: false });
    });
    vi.stubGlobal("fetch", harness.fetcher);
    const key = await scheduledEvent(harness.context);

    await runAlarm(harness.context, key);

    expect(postCalls(harness)).toHaveLength(0);
    expect(await harness.context.storage.get(DISCORD_ANNOUNCEMENT_STATUS_KEY)).toMatchObject({
      terminalOperations: { [STREAM_ID]: "skipped" },
      latest: { status: "skipped", reason: "settings_changed" },
    });
    expect(harness.scheduled).toHaveLength(1);
  });

  it("retries a rejected post-claim settings read before posting", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-06T09:00:00.000Z"));
    const harness = createContext();
    let failSettingsRead = true;
    harness.onSendingStatusWrite(() => {
      if (!failSettingsRead) return;
      failSettingsRead = false;
      harness.failNextSettingsRead();
    });
    vi.stubGlobal("fetch", harness.fetcher);
    const key = await scheduledEvent(harness.context);

    await expect(runAlarm(harness.context, key)).resolves.toBe("retain");
    expect(postCalls(harness)).toHaveLength(0);
    expect(await harness.context.storage.get(DISCORD_ANNOUNCEMENT_STATUS_KEY)).toMatchObject({
      latest: { status: "retrying", retryCount: 1 },
    });
    const retryAt = Date.now() + 30_000;
    expect(harness.scheduled.at(-1)).toEqual({ key, deadline: retryAt });

    vi.setSystemTime(retryAt);
    await runAlarm(harness.context, key);

    expect(postCalls(harness)).toHaveLength(1);
    expect(await harness.context.storage.get(DISCORD_ANNOUNCEMENT_STATUS_KEY)).toMatchObject({
      latest: { status: "sent" },
    });
  });

  it("does not post a scheduled announcement after the server connection changes", async () => {
    const harness = createContext();
    vi.stubGlobal("fetch", harness.fetcher);
    const key = await scheduledEvent(harness.context);
    harness.setConnection({
      channelId: CHANNEL_ID,
      guildId: "990000000000000197",
      connectedAt: "2026-12-06T09:30:00.000Z",
      connectedBy: "fictional-manager",
    });

    await runAlarm(harness.context, key);

    expect(harness.fetcher).not.toHaveBeenCalled();
    expect(postCalls(harness)).toHaveLength(0);
  });

  it("bounds Discord Retry-After and retries the same claimed occurrence", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-06T09:00:00.000Z"));
    const harness = createContext();
    harness.postResponses.push(
      Response.json(
        { message: "You are being rate limited.", retry_after: 86_400.5, global: false },
        { status: 429, headers: { "Retry-After": "86401" } },
      ),
      Response.json({ id: "990000000000000131" }),
    );
    vi.stubGlobal("fetch", harness.fetcher);
    const key = await scheduledEvent(harness.context);

    await expect(runAlarm(harness.context, key)).resolves.toBe("retain");
    const retry = harness.scheduled.at(-1);
    expect(retry?.deadline).toBe(Date.now() + 5 * 60_000);
    expect(await harness.context.storage.get(DISCORD_ANNOUNCEMENT_STATUS_KEY)).toMatchObject({ latest: { status: "retrying" } });
    vi.setSystemTime(retry?.deadline ?? Date.now());
    await runAlarm(harness.context, key);

    expect(postCalls(harness)).toHaveLength(2);
  });

  it("cancels a pending retry when announcement settings change", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-06T09:00:00.000Z"));
    const harness = createContext();
    harness.postResponses.push(Response.json({ message: "Rate limited." }, { status: 429, headers: { "Retry-After": "60" } }));
    vi.stubGlobal("fetch", harness.fetcher);
    const key = await scheduledEvent(harness.context);

    await expect(runAlarm(harness.context, key)).resolves.toBe("retain");
    const retry = harness.scheduled.at(-1);
    expect(await harness.context.storage.get(DISCORD_ANNOUNCEMENT_STATUS_KEY)).toMatchObject({ latest: { status: "retrying" } });
    harness.setSettings({ ...settings, announcementEnabled: false });
    vi.setSystemTime(retry?.deadline ?? Date.now());
    await runAlarm(harness.context, key);

    expect(postCalls(harness)).toHaveLength(1);
    expect(harness.scheduled.at(-1)).toEqual(retry);
    expect(await harness.context.storage.get(DISCORD_ANNOUNCEMENT_STATUS_KEY)).toMatchObject({
      terminalOperations: { [STREAM_ID]: "skipped" },
      latest: { status: "skipped", reason: "settings_changed" },
    });
  });

  it("recovers an abandoned sending claim as uncertain without reposting, then allows a later stream", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-06T09:00:00.000Z"));
    const harness = createContext({ failSentStatusWrite: 1 });
    vi.stubGlobal("fetch", harness.fetcher);
    const key = await scheduledEvent(harness.context);

    await expect(runAlarm(harness.context, key)).resolves.toBe("retain");
    expect(postCalls(harness)).toHaveLength(1);
    const recoveryAt = harness.scheduled.at(-1)?.deadline;
    vi.setSystemTime(new Date("2026-12-06T09:00:30.000Z"));
    await expect(runAlarm(harness.context, key)).resolves.toBe("retain");
    expect(postCalls(harness)).toHaveLength(1);

    vi.setSystemTime(recoveryAt ?? Date.now());
    await runAlarm(harness.context, key);
    expect(await harness.context.storage.get(DISCORD_ANNOUNCEMENT_STATUS_KEY)).toMatchObject({
      terminalOperations: { [STREAM_ID]: "uncertain" },
      latest: { status: "uncertain", reason: "delivery_unknown" },
    });
    expect(postCalls(harness)).toHaveLength(1);

    const laterKey = await scheduledEvent(harness.context, onlineEvent({
      triggerId: "fictional-next-stream-trigger",
      payload: { id: "990000000000000122", broadcaster_user_login: "lanternharbor" },
    }));
    await runAlarm(harness.context, laterKey);
    expect(postCalls(harness)).toHaveLength(2);
  });

  it("records a 502 as uncertain and never retries the POST", async () => {
    const harness = createContext();
    harness.postResponses.push(Response.json({ message: "Gateway failed." }, { status: 502 }));
    vi.stubGlobal("fetch", harness.fetcher);
    const key = await scheduledEvent(harness.context);

    await runAlarm(harness.context, key);
    await runAlarm(harness.context, key);

    expect(postCalls(harness)).toHaveLength(1);
    expect(harness.diagnostics).toHaveLength(1);
    expect(await harness.context.storage.get(DISCORD_ANNOUNCEMENT_STATUS_KEY)).toMatchObject({
      terminalOperations: { [STREAM_ID]: "uncertain" },
      latest: { status: "uncertain", reason: "delivery_unknown" },
    });
  });

  it("records a network error after the POST as uncertain without retrying", async () => {
    const harness = createContext();
    harness.postResponses.push(new Error("Connection reset."));
    vi.stubGlobal("fetch", harness.fetcher);
    const key = await scheduledEvent(harness.context);

    await runAlarm(harness.context, key);

    expect(postCalls(harness)).toHaveLength(1);
    expect(await harness.context.storage.get(DISCORD_ANNOUNCEMENT_STATUS_KEY)).toMatchObject({
      latest: { status: "uncertain", reason: "delivery_unknown" },
    });
  });

  it("records a forbidden post once and does not retry or throw", async () => {
    const harness = createContext();
    harness.postResponses.push(Response.json({ message: "Missing Permissions" }, { status: 403 }));
    vi.stubGlobal("fetch", harness.fetcher);
    const key = await scheduledEvent(harness.context);

    await expect(runAlarm(harness.context, key)).resolves.toBeUndefined();
    await expect(runAlarm(harness.context, key)).resolves.toBeUndefined();

    expect(postCalls(harness)).toHaveLength(1);
    expect(harness.diagnostics).toHaveLength(1);
    expect(await harness.context.storage.get(DISCORD_ANNOUNCEMENT_STATUS_KEY)).toMatchObject({
      latest: { status: "failed", reason: "permissions_missing" },
    });
  });

  it("records an unknown channel as terminal once", async () => {
    const harness = createContext();
    harness.postResponses.push(Response.json({ message: "Unknown Channel" }, { status: 404 }));
    vi.stubGlobal("fetch", harness.fetcher);
    const key = await scheduledEvent(harness.context);

    await runAlarm(harness.context, key);
    await runAlarm(harness.context, key);

    expect(postCalls(harness)).toHaveLength(1);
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
