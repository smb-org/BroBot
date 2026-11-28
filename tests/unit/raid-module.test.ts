import { describe, expect, it, vi } from "vitest";

import { raidModule, processRaid } from "../../src/modules/raid";
import { raidSettingsSchema } from "../../src/modules/raid/contracts";
import type { RaidSettings } from "../../src/modules/raid/contracts";
import type { ModuleEvent } from "../../src/modules/contract";

const event = (
  payload: Record<string, unknown>,
  settings: RaidSettings = raidModule.defaultSettings,
  subscriptionVariant = "incoming",
): ModuleEvent<RaidSettings> => ({
  channelId: "kanal-a",
  subscriptionType: "channel.raid",
  subscriptionVariant,
  triggerId: "trigger-raid",
  payload,
  settings,
  receivedAt: "2026-09-20T10:00:00.000Z",
  actor: null,
  chatStatus: null,
});

const incomingRaid = (viewers: number): Record<string, unknown> => ({
  from_broadcaster_user_id: "quelle-1",
  from_broadcaster_user_login: "quelle",
  to_broadcaster_user_id: "kanal-a",
  viewers,
});

describe("Raid module", () => {
  it("silently resets old stored thresholds to the new defaults", () => {
    expect(raidSettingsSchema.parse({
      mindestZuschauer: 50,
      textLong: "full",
      textShort: "klein",
    })).toEqual({
      shoutoutEnabled: true,
      shoutoutThreshold: 3,
      actionOrder: "shoutout_first",
      firstActionDelaySeconds: 0,
      secondActionDelaySeconds: 0,
      textThreshold: 3,
      textLong: "full",
      textLongTarget: "channel_default",
      textShort: "klein",
      textShortTarget: "channel_default",
    });
  });

  it("subscribes to channel.raid without a broadcaster scope", () => {
    expect(raidModule.eventSubTypes).toEqual(["channel.raid"]);
    expect(raidModule.broadcasterScopes).toBeUndefined();
  });

  it("produces a shoutout and the full chat line at the shoutout threshold", () => {
    const result = processRaid(event(incomingRaid(8), {
      shoutoutEnabled: true,
      shoutoutThreshold: 3,
      textThreshold: 3,
      textLong: "Willkommen {channel} mit {viewers} Zuschauern!",
      textShort: "Danke {channel}!",
    }));

    expect(result.actions).toEqual([
      { kind: "shoutout", targetChannelId: "quelle-1", targetLogin: "quelle" },
      { kind: "chat", text: "Willkommen quelle mit 8 Zuschauern!", target: "source_only" },
    ]);
  });

  it("keeps zero-delay actions immediate in either configured order", async () => {
    const settings = {
      ...raidModule.defaultSettings,
      textLong: "Danke {channel}!",
      textLongTarget: "source_only" as const,
      actionOrder: "welcome_first" as const,
      firstActionDelaySeconds: 0,
      secondActionDelaySeconds: 0,
    };

    expect(processRaid(event(incomingRaid(8), settings)).actions).toEqual([
      { kind: "chat", text: "Danke quelle!", target: "source_only" },
      { kind: "shoutout", targetChannelId: "quelle-1", targetLogin: "quelle" },
    ]);
    expect(processRaid(event(incomingRaid(8), {
      ...settings,
      actionOrder: "shoutout_first",
    })).actions).toEqual([
      { kind: "shoutout", targetChannelId: "quelle-1", targetLogin: "quelle" },
      { kind: "chat", text: "Danke quelle!", target: "source_only" },
    ]);

    const scheduleAlarm = vi.fn().mockResolvedValue(undefined);
    const scheduled = await processRaid(event(incomingRaid(8), settings), undefined, {
      storage: { put: vi.fn().mockResolvedValue(undefined) },
      scheduleAlarm,
    });
    expect(scheduled.actions).toHaveLength(2);
    expect(scheduleAlarm).not.toHaveBeenCalled();
  });

  it("schedules delayed actions in order from the raid time and stores their rendered data", async () => {
    const storage = { put: vi.fn<(key: string, payload: unknown) => Promise<void>>().mockResolvedValue(undefined) };
    const scheduleAlarm = vi.fn().mockResolvedValue(undefined);
    const eventTime = Date.parse("2026-09-20T10:00:00.000Z");
    const settings = {
      ...raidModule.defaultSettings,
      actionOrder: "welcome_first" as const,
      firstActionDelaySeconds: 12,
      secondActionDelaySeconds: 25,
      textLong: "Welcome {channel}: {viewers}",
      textLongTarget: "all_chats" as const,
    };

    const result = await processRaid({ ...event(incomingRaid(8), settings), receivedAt: new Date(eventTime).toISOString() }, undefined, {
      storage,
      scheduleAlarm,
    });

    expect(result.actions).toEqual([]);
    expect(scheduleAlarm.mock.calls).toEqual([
      ["actions", "raid:trigger-raid:welcome", eventTime + 12_000, undefined, null],
      ["actions", "raid:trigger-raid:shoutout", eventTime + 37_000, undefined, null],
    ]);
    expect(storage.put.mock.calls).toEqual([
      ["action:raid:trigger-raid:welcome", expect.objectContaining({
        triggerId: "trigger-raid",
        action: { kind: "chat", text: "Welcome quelle: 8", target: "all_chats" },
        retried: false,
      })],
      ["action:raid:trigger-raid:shoutout", expect.objectContaining({
        triggerId: "trigger-raid",
        action: { kind: "shoutout", targetChannelId: "quelle-1", targetLogin: "quelle" },
        retried: false,
      })],
    ]);

    const shoutoutFirstSchedule = vi.fn().mockResolvedValue(undefined);
    await processRaid({ ...event(incomingRaid(8), { ...settings, actionOrder: "shoutout_first" }), receivedAt: new Date(eventTime).toISOString() }, undefined, {
      storage: { put: vi.fn().mockResolvedValue(undefined) },
      scheduleAlarm: shoutoutFirstSchedule,
    });
    expect(shoutoutFirstSchedule.mock.calls).toEqual([
      ["actions", "raid:trigger-raid:shoutout", eventTime + 12_000, undefined, null],
      ["actions", "raid:trigger-raid:welcome", eventTime + 37_000, undefined, null],
    ]);
  });

  it("keeps the welcome action and suppression diagnostic when the shoutout is not eligible", async () => {
    const scheduleAlarm = vi.fn().mockResolvedValue(undefined);
    const storage = { put: vi.fn().mockResolvedValue(undefined) };
    const result = await processRaid(event(incomingRaid(2), {
      ...raidModule.defaultSettings,
      firstActionDelaySeconds: 3,
      secondActionDelaySeconds: 10,
      textShort: "Danke {channel} für {viewers}!",
    }), undefined, {
      storage,
      scheduleAlarm,
      resolveDefaultChatTarget: () => Promise.resolve("where_asked"),
    });

    expect(result.diagnostics).toContainEqual({
      code: "shoutout.suppressed",
      detail: { reason: "below_threshold", viewers: 2, threshold: 3 },
    });
    expect(scheduleAlarm.mock.calls).toEqual([
      ["actions", "raid:trigger-raid:welcome", Date.parse("2026-09-20T10:00:00.000Z") + 3_000, undefined, null],
    ]);
    expect(storage.put).toHaveBeenCalledWith("action:raid:trigger-raid:welcome", expect.objectContaining({
      action: { kind: "chat", text: "Danke quelle für 2!", target: "where_asked" },
    }));
  });

  it("leaves inherited raid chat destinations unset for the host to resolve", () => {
    const result = processRaid(event(incomingRaid(8), {
      ...raidModule.defaultSettings,
      textLongTarget: "channel_default",
    }));

    expect(result.actions.some((action) => action.kind === "chat" && action.target === undefined)).toBe(true);
    expect(raidSettingsSchema.parse({
      ...raidModule.defaultSettings,
      textLongTarget: "channel_default",
    }).textLongTarget).toBe("channel_default");
  });

  it("produces only the full chat line at the shoutout threshold when the switch is off", () => {
    const result = processRaid(event(incomingRaid(8), {
      shoutoutEnabled: false,
      shoutoutThreshold: 3,
      textThreshold: 3,
      textLong: "Voll {channel} {viewers}",
      textShort: "Danke {channel} für {viewers}!",
    }));

    expect(result.actions).toEqual([
      { kind: "chat", text: "Voll quelle 8", target: "source_only" },
    ]);
    expect(result.diagnostics).toEqual([{
      code: "shoutout.suppressed",
      detail: { reason: "disabled", viewers: 8, threshold: 3 },
    }]);
  });

  it("produces only the short chat line below the shoutout threshold", () => {
    const result = processRaid(event(incomingRaid(2), {
      shoutoutEnabled: true,
      shoutoutThreshold: 3,
      textThreshold: 3,
      textLong: "Voll {channel} {viewers}",
      textShort: "Danke {channel} für {viewers}!",
    }));

    expect(result.actions).toEqual([
      { kind: "chat", text: "Danke quelle für 2!", target: "source_only" },
    ]);
    expect(result.diagnostics).toEqual([{
      code: "shoutout.suppressed",
      detail: { reason: "below_threshold", viewers: 2, threshold: 3 },
    }]);
  });

  it("applies the shoutout and text thresholds independently", () => {
    const result = processRaid(event(incomingRaid(10), {
      shoutoutEnabled: true,
      shoutoutThreshold: 50,
      textThreshold: 5,
      textLong: "Voll {channel} {viewers}",
      textShort: "Klein {channel} {viewers}",
    }));

    expect(result.actions).toEqual([
      { kind: "chat", text: "Voll quelle 10", target: "source_only" },
    ]);
    expect(result.diagnostics).toEqual([{
      code: "shoutout.suppressed",
      detail: { reason: "below_threshold", viewers: 10, threshold: 50 },
    }]);
  });

  it("reports an outgoing raid and produces no action", () => {
    const result = processRaid(event({
      from_broadcaster_user_id: "kanal-a",
      to_broadcaster_user_id: "ziel-1",
      viewers: 20,
    }, raidModule.defaultSettings, "outgoing"));

    expect(result.actions).toEqual([]);
    expect(result.diagnostics).toEqual([{
      code: "raid.outgoing",
      detail: { targetChannelId: "ziel-1", viewers: 20 },
    }]);
  });

  it("replaces both placeholders and treats a threshold of zero as inclusive", () => {
    const result = processRaid(event(incomingRaid(0), {
      shoutoutEnabled: true,
      shoutoutThreshold: 0,
      textThreshold: 0,
      textLong: "{channel}/{viewers}",
      textShort: "klein",
    }));

    expect(result.actions).toEqual([
      { kind: "shoutout", targetChannelId: "quelle-1", targetLogin: "quelle" },
      { kind: "chat", text: "quelle/0", target: "source_only" },
    ]);
  });

  it("gives a reason for a raid below the threshold", () => {
    const result = processRaid(event(incomingRaid(2), {
      shoutoutEnabled: true,
      shoutoutThreshold: 3,
      textThreshold: 3,
      textLong: "full",
      textShort: "klein",
    }));

    expect(result.diagnostics).toEqual([{
      code: "shoutout.suppressed",
      detail: { reason: "below_threshold", viewers: 2, threshold: 3 },
    }]);
  });

  it("no longer replaces German raid placeholders", () => {
    const result = processRaid(event(incomingRaid(8), {
      shoutoutEnabled: false,
      shoutoutThreshold: 3,
      textThreshold: 3,
      textLong: "{kanal} {zuschauer}",
      textShort: "klein",
    }));

    expect(result.actions).toEqual([{ kind: "chat", text: "{kanal} {zuschauer}", target: "source_only" }]);
  });

  it("turns each raid announcement off independently while preserving the shoutout", () => {
    const settings = {
      shoutoutEnabled: true,
      shoutoutThreshold: 3,
      textThreshold: 3,
      textLong: "Saved full text",
      textLongEnabled: false,
      textShort: "Danke {channel}",
    };
    expect(raidSettingsSchema.safeParse(settings).success).toBe(true);
    expect(processRaid(event(incomingRaid(8), settings)).actions).toEqual([
      { kind: "shoutout", targetChannelId: "quelle-1", targetLogin: "quelle" },
    ]);
    expect(processRaid(event(incomingRaid(2), settings)).actions).toEqual([
      { kind: "chat", text: "Danke quelle", target: "source_only" },
    ]);
  });

  it("turns the short message off while preserving its saved text", () => {
    const settings = {
      ...raidModule.defaultSettings,
      textShort: "Saved short text",
      textShortEnabled: false,
    };

    expect(processRaid(event(incomingRaid(2), settings)).actions).toEqual([]);
    expect(settings.textShort).toBe("Saved short text");
  });

  it("rejects an enabled raid message with no text", () => {
    const result = raidSettingsSchema.safeParse({ ...raidModule.defaultSettings, textLong: "  ", textLongEnabled: true });

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues.map((issue) => issue.path)).toContainEqual(["textLong"]);
  });
});
