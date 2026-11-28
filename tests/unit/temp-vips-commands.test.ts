import { describe, expect, it, vi } from "vitest";

import type { DryRunEntryReport } from "../../src/contracts/dry-run";
import type { ModuleDryRunContext, ModuleEvent, ModuleExecutionContext, ModuleTempVipRow } from "../../src/modules/contract";
import { DEFAULT_TEMP_VIPS_SETTINGS } from "../../src/modules/temp_vips/contracts";
import type { TempVipsSettings } from "../../src/modules/temp_vips/contracts";
import { dryRunTempVipsChatMessage } from "../../src/modules/temp_vips/dry-run";
import { TEMP_VIPS_CHAT_COMMANDS } from "../../src/modules/temp_vips/contracts/chat-commands";
import { processTempVipsChatMessage } from "../../src/modules/temp_vips/service";

const target = { userId: "target-user", login: "gamer", displayName: "Gamer" };
const expiry = "2026-11-02T11:30:00.000Z";

const vipRow = (overrides: Partial<ModuleTempVipRow> = {}): ModuleTempVipRow => ({
  ...target,
  expiresAt: expiry,
  grantedAt: "2026-11-01T10:00:00.000Z",
  grantedByUserId: "mod-user",
  grantedByLogin: "moderator",
  source: "command",
  classification: "temporary",
  confirmation: "confirmed",
  expiryReminderAt: null,
  removalFailedAt: null,
  removalAttempts: 0,
  removalError: null,
  endReason: null,
  ...overrides,
});

const makeEvent = (
  text: string,
  chatStatus: readonly ("subscriber" | "vip" | "moderator" | "broadcaster")[] | null = ["moderator"],
  settings: TempVipsSettings = DEFAULT_TEMP_VIPS_SETTINGS,
): ModuleEvent<TempVipsSettings> => ({
  channelId: "channel-1",
  subscriptionType: "channel.chat.message",
  triggerId: "message-1",
  payload: {
    chatter_user_id: "mod-user",
    chatter_user_login: "moderator",
    chatter_user_name: "Moderator",
    message_id: "message-1",
    message: { text },
  },
  settings,
  receivedAt: "2026-11-01T10:00:00.000Z",
  actor: null,
  chatStatus,
});

const makeModerationEvent = (action: "vip" | "unvip", moderatorUserId = "other-mod"): ModuleEvent<TempVipsSettings> => ({
  channelId: "channel-1",
  subscriptionType: "channel.moderate",
  triggerId: `moderation-${action}-1`,
  payload: {
    action,
    [action]: { user: { user_id: target.userId, user_login: target.login, user_name: target.displayName } },
    moderator_user_id: moderatorUserId,
  },
  settings: DEFAULT_TEMP_VIPS_SETTINGS,
  receivedAt: "2026-11-01T10:00:00.000Z",
  eventSubTimestamp: "2026-11-01T10:00:01.000Z",
  actor: null,
  chatStatus: null,
});

const makeContext = (options: {
  language?: "de" | "en";
  mode?: "observe" | "managed";
  lookup?: (login: string) => Promise<typeof target | null>;
  list?: () => Promise<ModuleTempVipRow[]>;
  grant?: (request: unknown) => Promise<{ status: string; row?: ModuleTempVipRow; allowedDurationMs?: number; limit?: number; reason?: string }>;
  end?: (request: unknown) => Promise<{ status: string; reason?: string }>;
} = {}): ModuleExecutionContext => ({
  channelLanguage: vi.fn(() => Promise.resolve(options.language ?? "en")),
  channelTimeZone: vi.fn(() => Promise.resolve("Europe/Berlin")),
  botUserId: vi.fn(() => Promise.resolve("bot-user")),
  lookupUserByLogin: vi.fn(options.lookup ?? ((login) => Promise.resolve({ ...target, login }))),
  tempVips: {
    mode: vi.fn(() => Promise.resolve(options.mode ?? "managed")),
    recordIntent: vi.fn(() => Promise.resolve({ status: "intent_recorded" })),
    grant: vi.fn(options.grant ?? (() => Promise.resolve({ status: "granted", row: vipRow() }))),
    extend: vi.fn(() => Promise.resolve({ status: "extended", row: vipRow() })),
    importExisting: vi.fn(() => Promise.resolve({ status: "imported", row: vipRow() })),
    end: vi.fn(options.end ?? (() => Promise.resolve({ status: "ended", reason: "ended_early" }))),
    release: vi.fn(() => Promise.resolve({ status: "released" })),
    list: vi.fn(options.list ?? (() => Promise.resolve([]))),
    runExpiry: vi.fn(() => Promise.resolve({ removed: 0, queued: 0 })),
    handleRemoved: vi.fn(() => Promise.resolve({ status: "ignored" })),
    handleModeration: vi.fn(() => Promise.resolve({ status: "observed" })),
  },
} as unknown as ModuleExecutionContext);

describe("temporary VIP chat commands", () => {
  it("declares the three fixed commands and their chat roles", () => {
    expect(TEMP_VIPS_CHAT_COMMANDS.map(({ name }) => name)).toEqual(["!vip", "!unvip", "!viptime"]);
    expect(TEMP_VIPS_CHAT_COMMANDS.map(({ minimumChatStatus }) => minimumChatStatus)).toEqual([
      "moderator", "moderator", "everyone",
    ]);
    expect(TEMP_VIPS_CHAT_COMMANDS.every(({ description }) => description.de.length > 0 && description.en.length > 0)).toBe(true);
  });

  it("grants through the channel VIP RPC and replies in the channel time zone", async () => {
    const context = makeContext();

    const result = await processTempVipsChatMessage(makeEvent("!vip @gamer 30m"), context);

    expect(context.tempVips.grant).toHaveBeenCalledWith(expect.objectContaining({
      operationId: "message-1",
      person: target,
      grantedBy: { userId: "mod-user", login: "moderator" },
      durationMs: 30 * 60_000,
      maximumRemainingMs: 90 * 24 * 60 * 60_000,
      source: "command",
    }));
    const reply = result.actions[0];
    expect(reply?.kind).toBe("chat");
    if (reply?.kind !== "chat") return;
    expect(reply.automated).toBe(false);
    expect(reply.text).toContain("2 Nov 2026, 12:30 (Europe/Berlin)");
  });

  it("uses the configured default duration when !vip omits one", async () => {
    const context = makeContext();
    const settings: TempVipsSettings = { ...DEFAULT_TEMP_VIPS_SETTINGS, defaultDurationDays: 3 };

    await processTempVipsChatMessage(makeEvent("!vip @gamer", ["moderator"], settings), context);

    expect(context.tempVips.grant).toHaveBeenCalledWith(expect.objectContaining({ durationMs: 3 * 24 * 60 * 60_000 }));
  });

  it("passes the regrant and concurrent limit settings to the grant store", async () => {
    const context = makeContext();
    const settings: TempVipsSettings = {
      ...DEFAULT_TEMP_VIPS_SETTINGS,
      regrantMode: "replace",
      maximumConcurrent: 12,
    };

    await processTempVipsChatMessage(makeEvent("!vip @gamer", ["moderator"], settings), context);

    expect(context.tempVips.grant).toHaveBeenCalledWith(expect.objectContaining({
      regrantMode: "replace",
      maximumConcurrent: 12,
    }));
  });

  it("explains a reached concurrent limit in the channel language", async () => {
    const context = makeContext({
      language: "de",
      grant: () => Promise.resolve({ status: "limit_reached", limit: 3 }),
    });

    const result = await processTempVipsChatMessage(makeEvent("!vip @gamer"), context);

    expect(result.actions).toContainEqual(expect.objectContaining({
      kind: "chat",
      text: "Gerade sind schon 3 temporäre VIPs vergeben. Versuch es später noch einmal.",
    }));
  });

  it("does not run moderator commands for viewers", async () => {
    const context = makeContext();

    const result = await processTempVipsChatMessage(makeEvent("!vip @gamer 30m", []), context);

    expect(context.tempVips.grant).not.toHaveBeenCalled();
    expect(context.lookupUserByLogin).not.toHaveBeenCalled();
    expect(result.actions).toEqual([]);
  });

  it("lets everyone check their own managed VIP in German", async () => {
    const context = makeContext({
      language: "de",
      list: () => Promise.resolve([vipRow({ userId: "mod-user", login: "moderator", displayName: "Moderator" })]),
    });

    const result = await processTempVipsChatMessage(makeEvent("!viptime", []), context);

    expect(context.tempVips.list).toHaveBeenCalledOnce();
    expect(context.lookupUserByLogin).not.toHaveBeenCalled();
    const reply = result.actions[0];
    expect(reply?.kind).toBe("chat");
    if (reply?.kind !== "chat") return;
    expect(reply.automated).toBe(false);
    expect(reply.text).toContain("noch 1 Tag 1 Std. 30 Min.");
    expect(reply.text).toContain("02.11.2026, 12:30 (Europe/Berlin)");
  });

  it("ends only a managed VIP through the backend RPC", async () => {
    const context = makeContext();

    const result = await processTempVipsChatMessage(makeEvent("!unvip @gamer"), context);

    expect(context.tempVips.end).toHaveBeenCalledWith({ operationId: "message-1", userId: "target-user" });
    expect(result.actions[0]).toMatchObject({ kind: "chat", automated: false });
  });

  it("records an observe-mode VIP intent and asks a moderator to run the Twitch command", async () => {
    const context = makeContext({ mode: "observe", language: "de" });

    const result = await processTempVipsChatMessage(makeEvent("!vip @gamer 30m"), context);

    expect(context.tempVips.recordIntent).toHaveBeenCalledWith(expect.objectContaining({
      operationId: "message-1",
      person: target,
      grantedBy: { userId: "mod-user", login: "moderator" },
      expiresAt: "2026-11-01T10:30:00.000Z",
    }));
    expect(context.tempVips.grant).not.toHaveBeenCalled();
    const reply = result.actions[0];
    if (reply?.kind !== "chat") throw new Error("Expected the observe-mode instruction reply.");
    expect(reply.text).toContain("/vip @gamer");
  });

  it("tells moderators to run Twitch unVIP directly in observe mode", async () => {
    const context = makeContext({ mode: "observe", language: "en" });

    const result = await processTempVipsChatMessage(makeEvent("!unvip @gamer"), context);

    expect(context.tempVips.end).not.toHaveBeenCalled();
    const reply = result.actions[0];
    if (reply?.kind !== "chat") throw new Error("Expected the observe-mode instruction reply.");
    expect(reply.text).toContain("/unvip @gamer");
  });

  it.each(["vip", "unvip"] as const)("passes a channel.moderate %s action to the queue", async (action) => {
    const context = makeContext();

    await processTempVipsChatMessage(makeModerationEvent(action), context);

    expect(context.tempVips.handleModeration).toHaveBeenCalledWith({
      triggerId: `moderation-${action}-1`,
      action,
      person: target,
      moderatorUserId: "other-mod",
      eventSubTimestamp: "2026-11-01T10:00:01.000Z",
    });
  });

  it("queues the bot's own managed unVIP moderation event for lifecycle ordering", async () => {
    const context = makeContext();

    await processTempVipsChatMessage(makeModerationEvent("unvip", "bot-user"), context);

    expect(context.tempVips.handleModeration).toHaveBeenCalledWith(expect.objectContaining({
      action: "unvip",
      moderatorUserId: "bot-user",
    }));
  });

  it("processes broadcaster-authored unVIP events in observe mode", async () => {
    const context = makeContext({ mode: "observe" });

    await processTempVipsChatMessage(makeModerationEvent("unvip", "channel-1"), context);

    expect(context.tempVips.handleModeration).toHaveBeenCalledWith(expect.objectContaining({
      action: "unvip",
      moderatorUserId: "channel-1",
    }));
  });

  it.each([
    ["permanent_vip", "ist dauerhaft eingestuft"],
    ["unclassified_vip", "noch nicht eingestuft"],
  ])("explains why !vip cannot take over a %s row", async (status, expected) => {
    const context = makeContext({ language: "de", grant: () => Promise.resolve({ status }) });

    const result = await processTempVipsChatMessage(makeEvent("!vip @gamer 30m"), context);

    const reply = result.actions[0];
    expect(reply?.kind).toBe("chat");
    if (reply?.kind !== "chat") return;
    expect(reply.text).toContain(expected);
  });

  it.each([
    ["permanent", "permanent_vip", "ist dauerhaft eingestuft"],
    ["unclassified", "unclassified_vip", "noch nicht eingestuft"],
  ] as const)("refuses !unvip for a %s row in observe and managed mode", async (classification, status, expected) => {
    for (const mode of ["observe", "managed"] as const) {
      const context = makeContext({
        language: "de",
        mode,
        list: () => Promise.resolve([vipRow({ classification })]),
        end: () => Promise.resolve({ status }),
      });

      const result = await processTempVipsChatMessage(makeEvent("!unvip @gamer"), context);

      const reply = result.actions[0];
      expect(reply?.kind).toBe("chat");
      if (reply?.kind === "chat") expect(reply.text).toContain(expected);
      if (mode === "observe") {
        expect(context.tempVips.end).not.toHaveBeenCalled();
        expect(context.tempVips.list).toHaveBeenCalledOnce();
      } else {
        expect(context.tempVips.end).toHaveBeenCalledOnce();
      }
    }
  });


  it("replies with a duration example when the duration is invalid", async () => {
    const context = makeContext({ language: "de" });

    const result = await processTempVipsChatMessage(makeEvent("!vip @gamer 9m"), context);

    expect(context.tempVips.grant).not.toHaveBeenCalled();
    const reply = result.actions[0];
    expect(reply?.kind).toBe("chat");
    if (reply?.kind !== "chat") return;
    expect(reply.text).toContain("!vip @name 30m");
  });

  it("refuses unknown Twitch logins without calling the VIP RPC", async () => {
    const context = makeContext({ lookup: () => Promise.resolve(null) });

    const result = await processTempVipsChatMessage(makeEvent("!vip @missing 30m"), context);

    expect(context.tempVips.grant).not.toHaveBeenCalled();
    const reply = result.actions[0];
    expect(reply?.kind).toBe("chat");
    if (reply?.kind !== "chat") return;
    expect(reply.text).toContain("couldn't find");
  });

  it.each<[string, typeof target]>([
    ["the broadcaster", { ...target, userId: "channel-1" }],
    ["the bot", { ...target, userId: "bot-user" }],
  ])("refuses %s as a temporary VIP target", async (_description, protectedUser) => {
    const context = makeContext({ lookup: () => Promise.resolve(protectedUser) });

    const result = await processTempVipsChatMessage(makeEvent("!vip @gamer 30m"), context);

    expect(context.tempVips.grant).not.toHaveBeenCalled();
    const reply = result.actions[0];
    expect(reply?.kind).toBe("chat");
    if (reply?.kind !== "chat") return;
    expect(reply.text).toContain("cannot be temporary VIPs");
  });

  it("returns a read-only indeterminate dry-run row for a valid VIP command", async () => {
    const context = {
      botUserId: vi.fn(() => Promise.resolve("bot-user")),
      channelLanguage: vi.fn(() => Promise.resolve("en" as const)),
      channelTimeZone: vi.fn(() => Promise.resolve("Europe/Berlin")),
      lookupUserByLogin: vi.fn(() => Promise.resolve(target)),
      defaultChatTarget: "source_only" as const,
    } as unknown as ModuleDryRunContext;

    const result = await dryRunTempVipsChatMessage(makeEvent("!vip @gamer 30m"), context);

    expect(result).toMatchObject<readonly Partial<DryRunEntryReport>[]> ([{
      moduleId: "temp_vips",
      outcome: "indeterminate",
      effects: [],
      templateNotes: [{ code: "template.deferred_live" }],
    }]);
    expect(context.lookupUserByLogin).toHaveBeenCalledWith("gamer");
  });

  const dryRunContextFor = (user: typeof target): ModuleDryRunContext => ({
    botUserId: vi.fn(() => Promise.resolve("bot-user")),
    channelLanguage: vi.fn(() => Promise.resolve("en" as const)),
    channelTimeZone: vi.fn(() => Promise.resolve("Europe/Berlin")),
    lookupUserByLogin: vi.fn(() => Promise.resolve(user)),
    defaultChatTarget: "source_only" as const,
  } as unknown as ModuleDryRunContext);

  it("dry-run ignores moderator commands from viewers", async () => {
    expect(await dryRunTempVipsChatMessage(makeEvent("!vip @gamer 30m", null), dryRunContextFor(target))).toEqual([]);
    expect(await dryRunTempVipsChatMessage(makeEvent("!unvip @gamer", ["vip"]), dryRunContextFor(target))).toEqual([]);
  });

  it("dry-run previews the refusal for the broadcaster as target", async () => {
    const result = await dryRunTempVipsChatMessage(
      makeEvent("!vip @gamer 30m", ["broadcaster"]),
      dryRunContextFor({ ...target, userId: "channel-1" }),
    );

    expect(result[0]).toMatchObject({ outcome: "fires" });
    expect(result[0]?.effects[0]).toMatchObject({ kind: "chat", automated: false });
  });

  it("lets the broadcaster grant and lets everyone use !viptime", async () => {
    const context = makeContext();
    await processTempVipsChatMessage(makeEvent("!vip @gamer 30m", ["broadcaster"]), context);
    expect(context.tempVips.grant).toHaveBeenCalledTimes(1);
    await processTempVipsChatMessage(makeEvent("!viptime", null), context);
    expect(context.tempVips.list).toHaveBeenCalledTimes(1);
  });

  const roles = [
    ["viewer", [], false],
    ["subscriber", ["subscriber"], false],
    ["VIP", ["vip"], false],
    ["moderator", ["moderator"], true],
    ["broadcaster", ["broadcaster"], true],
  ] as const;

  describe.each(["!vip @gamer 30m", "!unvip @gamer"])("live authorization for %s", (text) => {
    it.each(roles)("%s", async (_name, status, allowed) => {
      const context = makeContext();
      const result = await processTempVipsChatMessage(makeEvent(text, status), context);
      const mutation = text.startsWith("!vip") ? context.tempVips.grant : context.tempVips.end;
      if (allowed) {
        expect(context.lookupUserByLogin).toHaveBeenCalledOnce();
        expect(mutation).toHaveBeenCalledOnce();
      } else {
        expect(context.lookupUserByLogin).not.toHaveBeenCalled();
        expect(context.tempVips.grant).not.toHaveBeenCalled();
        expect(context.tempVips.end).not.toHaveBeenCalled();
        expect(result.actions).toEqual([]);
      }
    });
  });

  const grantMatrix = [
    ["extended", { status: "extended", row: vipRow() }, "de", "verlängert", "02.11.2026, 12:30"],
    ["extended", { status: "extended", row: vipRow() }, "en", "extended", "2 Nov 2026, 12:30"],
    ["maximum_exceeded", { status: "maximum_exceeded", allowedDurationMs: 2 * 3_600_000 }, "de", "höchstens 2 Std.", null],
    ["maximum_exceeded", { status: "maximum_exceeded", allowedDurationMs: 2 * 3_600_000 }, "en", "at most 2h", null],
    ["queued", { status: "queued" }, "de", "Warteschlange", null],
    ["queued", { status: "queued" }, "en", "is queued", null],
    ["already_vip", { status: "already_vip" }, "de", "bereits VIP", null],
    ["already_vip", { status: "already_vip" }, "en", "already a VIP", null],
    ["rejected", { status: "rejected", reason: "no_slots" }, "de", "keine VIP-Plätze frei", null],
    ["rejected", { status: "rejected", reason: "no_slots" }, "en", "no VIP slots are available", null],
  ] as const;

  it.each(grantMatrix)("replies to a %s grant result (%s %s)", async (_status, result, language, essential, absolute) => {
    const context = makeContext({ language, grant: () => Promise.resolve(result as { status: string }) });

    const out = await processTempVipsChatMessage(makeEvent("!vip @gamer 30m"), context);

    expect(out.actions[0]).toMatchObject({ kind: "chat", automated: false });
    const text = (out.actions[0] as { text: string }).text;
    expect(text).toContain(essential);
    if (absolute !== null) expect(text).toContain(`${absolute} (Europe/Berlin)`);
  });

  it.each([
    ["de", "kein zeitlich begrenztes VIP"],
    ["en", "has no temporary VIP"],
  ] as const)("replies to a not_managed !unvip result in %s", async (language, essential) => {
    const context = makeContext({ language, end: () => Promise.resolve({ status: "not_managed" }) });

    const out = await processTempVipsChatMessage(makeEvent("!unvip @gamer"), context);

    expect(out.actions[0]).toMatchObject({ kind: "chat", automated: false });
    expect((out.actions[0] as { text: string }).text).toContain(essential);
  });

  it.each([
    ["de", "!viptime @gamer"],
    ["en", "!viptime @gamer"],
  ] as const)("reports an uncertain outcome without retry advice when the RPC throws (%s)", async (language, advice) => {
    for (const text of ["!vip @gamer 30m", "!unvip @gamer"]) {
      const boom = () => Promise.reject(new Error("alarm failed after enqueue"));
      const context = makeContext({ language, grant: boom, end: boom });

      const out = await processTempVipsChatMessage(makeEvent(text), context);

      const reply = (out.actions[0] as { text: string }).text;
      expect(reply).toContain(advice);
      expect(reply).not.toMatch(/try again shortly|erneut\.|gleich erneut/);
      expect(context.tempVips.grant).toHaveBeenCalledTimes(text.startsWith("!vip") ? 1 : 0);
    }
  });
});
