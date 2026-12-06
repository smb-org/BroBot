import type { ModuleAlarmContext, ModuleEvent, ModuleExecutionContext } from "../contract";
import {
  discordSettingsForLanguage,
  discordSettingsSchema,
  type DiscordAnnouncementStatus,
  type DiscordSettings,
} from "./contracts";
import {
  DiscordRequestError,
  discordApiRequest,
  isDiscordConfigured,
  listDiscordGuildRoles,
  listDiscordTextChannels,
} from "./adapters/discord";
import { getDiscordServerConnection } from "./repository";

const ANNOUNCEMENT_ALARM_PREFIX = "announcement:";
const ANNOUNCEMENT_PENDING_PREFIX = "announcement:pending:";
export const DISCORD_ANNOUNCEMENT_STATUS_KEY = "announcement:status";
const ANNOUNCEMENT_COOLDOWN_MS = 10 * 60_000;
const ANNOUNCEMENT_CLAIM_TIMEOUT_MS = 60_000;
const DISCORD_MESSAGE_MAX_LENGTH = 2_000;
const DISCORD_RETRY_MAX_MS = 5 * 60_000;
const DISCORD_RETRY_DELAYS_MS = [30_000, 60_000, 5 * 60_000] as const;
const DISCORD_MAX_RETRIES = 5;

interface PendingDiscordAnnouncement {
  operationId: string;
  triggerId: string;
  streamId: string | null;
  login: string;
  guildId: string;
  connectedAt: string;
  announcementChannelId: string;
  announcementPingRoleId: string | null;
  announcementText: string;
  retryCount?: number;
}

interface DiscordAnnouncementState {
  lastAnnouncement: { streamId: string | null; postedAt: string } | null;
  announcedStreams: Record<string, string>;
  terminalOperations: Record<string, "sent" | "failed" | "skipped" | "uncertain">;
  latest: {
    operationId: string;
    triggerId: string;
    streamId: string | null;
    status: "sending" | "retrying" | "sent" | "failed" | "skipped" | "uncertain";
    updatedAt: string;
    reason?: string;
    retryAt?: string;
    retryCount?: number;
  } | null;
}

export const publicDiscordAnnouncementStatus = (value: unknown): DiscordAnnouncementStatus | null => {
  if (recordOf(value) === null) return null;
  const state = parseAnnouncementState(value);
  return {
    lastAnnouncement: state.lastAnnouncement,
    latest: state.latest === null ? null : {
      status: state.latest.status,
      updatedAt: state.latest.updatedAt,
      ...(state.latest.reason === undefined ? {} : { reason: state.latest.reason }),
      ...(state.latest.retryAt === undefined ? {} : { retryAt: state.latest.retryAt }),
    },
  };
};

const emptyState = (): DiscordAnnouncementState => ({ lastAnnouncement: null, announcedStreams: {}, terminalOperations: {}, latest: null });

const recordOf = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;

const parseAnnouncementState = (value: unknown): DiscordAnnouncementState => {
  const record = recordOf(value);
  if (record === null) return emptyState();
  const last = recordOf(record.lastAnnouncement);
  const latest = recordOf(record.latest);
  const validStatuses = new Set(["sending", "retrying", "sent", "failed", "skipped", "uncertain"]);
  return {
    lastAnnouncement: last !== null && typeof last.postedAt === "string" &&
      (typeof last.streamId === "string" || last.streamId === null)
      ? { streamId: last.streamId, postedAt: last.postedAt }
      : null,
    announcedStreams: recordOf(record.announcedStreams) === null
      ? {}
      : Object.fromEntries(Object.entries(record.announcedStreams as Record<string, unknown>)
        .filter((entry): entry is [string, string] => typeof entry[1] === "string")),
    terminalOperations: recordOf(record.terminalOperations) === null
      ? {}
      : Object.fromEntries(Object.entries(record.terminalOperations as Record<string, unknown>)
        .filter((entry): entry is [string, "sent" | "failed" | "skipped" | "uncertain"] =>
          entry[1] === "sent" || entry[1] === "failed" || entry[1] === "skipped" || entry[1] === "uncertain")),
    latest: latest !== null && typeof latest.operationId === "string" && typeof latest.triggerId === "string" &&
      (typeof latest.streamId === "string" || latest.streamId === null) &&
      typeof latest.status === "string" && validStatuses.has(latest.status) && typeof latest.updatedAt === "string"
      ? {
        operationId: latest.operationId,
        triggerId: latest.triggerId,
        streamId: latest.streamId,
        status: latest.status as "sending" | "retrying" | "sent" | "failed" | "skipped" | "uncertain",
        updatedAt: latest.updatedAt,
        ...(typeof latest.reason === "string" ? { reason: latest.reason } : {}),
        ...(typeof latest.retryAt === "string" ? { retryAt: latest.retryAt } : {}),
        ...(typeof latest.retryCount === "number" && Number.isSafeInteger(latest.retryCount) ? { retryCount: latest.retryCount } : {}),
      }
      : null,
  };
};

const eventIdentity = (event: ModuleEvent): { operationId: string; streamId: string | null } | null => {
  const rawStreamId = event.payload.id;
  const streamId = typeof rawStreamId === "string" && /^[0-9]{1,20}$/u.test(rawStreamId) ? rawStreamId : null;
  const triggerId = event.triggerId.replace(/[^A-Za-z0-9_-]/gu, "_").slice(0, 180);
  const operationId = streamId ?? triggerId;
  return operationId.length === 0 ? null : { operationId, streamId };
};

const eventLogin = (event: ModuleEvent): string => {
  const login = event.payload.broadcaster_user_login;
  return typeof login === "string" && /^[A-Za-z0-9_]{1,25}$/u.test(login) ? login.toLowerCase() : event.channelId;
};

export const scheduleDiscordAnnouncement = async (
  event: ModuleEvent<DiscordSettings>,
  context: ModuleExecutionContext,
): Promise<void> => {
  if (event.subscriptionType !== "stream.online" || !event.settings.announcementEnabled ||
      event.settings.announcementChannelId === null || context.environment === undefined ||
      !isDiscordConfigured(context.environment) || context.storage === undefined) return;
  const connection = await getDiscordServerConnection(context.DB, event.channelId);
  if (connection === null) return;
  const identity = eventIdentity(event);
  if (identity === null) return;
  const pending: PendingDiscordAnnouncement = {
    ...identity,
    triggerId: event.triggerId,
    login: eventLogin(event),
    guildId: connection.guildId,
    connectedAt: connection.connectedAt,
    announcementChannelId: event.settings.announcementChannelId,
    announcementPingRoleId: event.settings.announcementPingRoleId,
    announcementText: event.settings.announcementText,
  };
  const alarmKey = `${ANNOUNCEMENT_ALARM_PREFIX}${identity.operationId}`;
  await context.storage.put(`${ANNOUNCEMENT_PENDING_PREFIX}${identity.operationId}`, pending);
  await context.scheduleAlarm("announcement", alarmKey, Date.now(), undefined, null);
};

const settingsForChannel = async (
  context: ModuleAlarmContext,
): Promise<DiscordSettings | null> => {
  const module = await context.DB.prepare(
    "SELECT enabled, settings FROM channel_modules WHERE channel_id = ? AND module_id = 'discord'",
  ).bind(context.channelId).first<{ enabled: number; settings: string }>();
  if (module === null || module.enabled !== 1) return null;
  let raw: unknown;
  try { raw = JSON.parse(module.settings); } catch { return null; }
  const language = (await context.DB.prepare("SELECT language FROM channels WHERE channel_id = ?")
    .bind(context.channelId).first<{ language: string }>())?.language === "en" ? "en" : "de";
  const defaults = discordSettingsForLanguage(language);
  const settings = discordSettingsSchema.safeParse({ ...defaults, ...(recordOf(raw) ?? {}) });
  return settings.success ? settings.data : null;
};

const setStatus = async (context: ModuleAlarmContext, state: DiscordAnnouncementState): Promise<void> => {
  await context.storage.put(DISCORD_ANNOUNCEMENT_STATUS_KEY, state);
};

const deletePending = async (context: ModuleAlarmContext, pending: PendingDiscordAnnouncement): Promise<void> => {
  await context.storage.delete(`${ANNOUNCEMENT_PENDING_PREFIX}${pending.operationId}`);
};

const truncateDiscordContent = (value: string, maximum: number): string => {
  let content = "";
  for (const character of value) {
    if (content.length + character.length > maximum) break;
    content += character;
  }
  return content;
};

const fallbackRenderedText = (template: string, values: Readonly<Record<string, string>>): string =>
  template.replace(/\{([^{}]+)\}/gu, (_match, variable: string) => {
    if (variable === "title" || variable === "game") return "";
    return values[variable] ?? "";
  });

const discordAnnouncementRetryAt =(retryAfterSeconds: number | null, now: number, retryCount: number): number => {
  const backoff = DISCORD_RETRY_DELAYS_MS[Math.min(Math.max(0, retryCount - 1), DISCORD_RETRY_DELAYS_MS.length - 1)] ?? DISCORD_RETRY_MAX_MS;
  if (retryAfterSeconds === null || !Number.isFinite(retryAfterSeconds) || retryAfterSeconds < 0) return now + backoff;
  return now + Math.min(DISCORD_RETRY_MAX_MS, Math.max(1_000, retryAfterSeconds * 1_000));
};

const finishFailure = async (
  context: ModuleAlarmContext,
  pending: PendingDiscordAnnouncement,
  state: DiscordAnnouncementState,
  reason: string,
  now: number,
): Promise<void> => {
  await setStatus(context, {
    ...state,
    terminalOperations: Object.fromEntries(Object.entries({ ...state.terminalOperations, [pending.operationId]: "failed" as const }).slice(-100)),
    latest: {
      operationId: pending.operationId,
      triggerId: pending.triggerId,
      streamId: pending.streamId,
      status: "failed",
      reason,
      updatedAt: new Date(now).toISOString(),
    },
  });
  await deletePending(context, pending);
  await context.writeDiagnostics?.(pending.triggerId, [{
    code: "discord.announcement.failed",
    detail: { reason },
  }], new Date(now).toISOString());
};

const finishUncertain = async (
  context: ModuleAlarmContext,
  pending: PendingDiscordAnnouncement,
  state: DiscordAnnouncementState,
  now: number,
): Promise<DiscordAnnouncementState> => {
  const updated: DiscordAnnouncementState = {
    ...state,
    terminalOperations: Object.fromEntries(Object.entries({ ...state.terminalOperations, [pending.operationId]: "uncertain" as const }).slice(-100)),
    latest: {
      operationId: pending.operationId,
      triggerId: pending.triggerId,
      streamId: pending.streamId,
      status: "uncertain",
      reason: "delivery_unknown",
      updatedAt: new Date(now).toISOString(),
    },
  };
  await setStatus(context, updated);
  await deletePending(context, pending);
  await context.writeDiagnostics?.(pending.triggerId, [{
    code: "discord.announcement.failed",
    detail: { reason: "delivery_unknown" },
  }], new Date(now).toISOString());
  return updated;
};

const pendingForClaim = (claim: NonNullable<DiscordAnnouncementState["latest"]>): PendingDiscordAnnouncement => ({
  operationId: claim.operationId,
  triggerId: claim.triggerId,
  streamId: claim.streamId,
  login: "",
  guildId: "",
  connectedAt: "",
  announcementChannelId: "",
  announcementPingRoleId: null,
  announcementText: "",
});

const queueRetry = async (
  context: ModuleAlarmContext,
  alarmKey: string,
  pending: PendingDiscordAnnouncement,
  state: DiscordAnnouncementState,
  retryAfterSeconds: number | null,
  now: number,
): Promise<"retain" | undefined> => {
  const previousCount = pending.retryCount ?? (state.latest?.operationId === pending.operationId ? state.latest.retryCount ?? 0 : 0);
  const retryCount = previousCount + 1;
  if (retryCount > DISCORD_MAX_RETRIES) {
    await finishFailure(context, pending, state, "retry_exhausted", now);
    return undefined;
  }
  const retryAt = discordAnnouncementRetryAt(retryAfterSeconds, now, retryCount);
  const retryPending = { ...pending, retryCount };
  await context.storage.put(`${ANNOUNCEMENT_PENDING_PREFIX}${pending.operationId}`, retryPending);
  await setStatus(context, {
    ...state,
    latest: {
      operationId: pending.operationId,
      triggerId: pending.triggerId,
      streamId: pending.streamId,
      status: "retrying",
      retryCount,
      retryAt: new Date(retryAt).toISOString(),
      updatedAt: new Date(now).toISOString(),
    },
  });
  await context.schedule(alarmKey, retryAt, undefined, null, undefined, undefined, "announcement");
  return "retain";
};

const skipAnnouncement = async (
  context: ModuleAlarmContext,
  pending: PendingDiscordAnnouncement,
  state: DiscordAnnouncementState,
  reason: string,
  now: number,
): Promise<void> => {
  await setStatus(context, {
    ...state,
    terminalOperations: Object.fromEntries(Object.entries({ ...state.terminalOperations, [pending.operationId]: "skipped" as const }).slice(-100)),
    latest: {
      operationId: pending.operationId,
      triggerId: pending.triggerId,
      streamId: pending.streamId,
      status: "skipped",
      reason,
      updatedAt: new Date(now).toISOString(),
    },
  });
  await deletePending(context, pending);
};

export const handleDiscordAnnouncementAlarm = async (
  context: ModuleAlarmContext,
  alarmKey: string,
): Promise<unknown> => {
  if (!alarmKey.startsWith(ANNOUNCEMENT_ALARM_PREFIX) || context.environment === undefined ||
      !isDiscordConfigured(context.environment)) return undefined;
  const operationId = alarmKey.slice(ANNOUNCEMENT_ALARM_PREFIX.length);
  if (operationId.length === 0) return undefined;
  const pendingValue = await context.storage.get(`${ANNOUNCEMENT_PENDING_PREFIX}${operationId}`);
  const pendingRecord = recordOf(pendingValue);
  if (pendingRecord === null || pendingRecord.operationId !== operationId || typeof pendingRecord.triggerId !== "string" ||
      (typeof pendingRecord.streamId !== "string" && pendingRecord.streamId !== null) || typeof pendingRecord.login !== "string" ||
      typeof pendingRecord.guildId !== "string" || typeof pendingRecord.connectedAt !== "string" ||
      typeof pendingRecord.announcementChannelId !== "string" ||
      (typeof pendingRecord.announcementPingRoleId !== "string" && pendingRecord.announcementPingRoleId !== null) ||
      typeof pendingRecord.announcementText !== "string" ||
      (pendingRecord.retryCount !== undefined && (!Number.isSafeInteger(pendingRecord.retryCount) || Number(pendingRecord.retryCount) < 0))) return undefined;
  const pending = pendingRecord as unknown as PendingDiscordAnnouncement;
  let now = Date.now();
  let state = parseAnnouncementState(await context.storage.get(DISCORD_ANNOUNCEMENT_STATUS_KEY));
  let current = state.latest?.operationId === pending.operationId ? state.latest : null;
  if (state.latest?.status === "sending") {
    const claimedAt = Date.parse(state.latest.updatedAt);
    if (Number.isFinite(claimedAt) && now - claimedAt < ANNOUNCEMENT_CLAIM_TIMEOUT_MS) {
      await context.schedule(alarmKey, claimedAt + ANNOUNCEMENT_CLAIM_TIMEOUT_MS, undefined, null, undefined, undefined, "announcement");
      return "retain";
    }
    const recoveryToken = await context.beginDiscordReconcileMutation();
    if (recoveryToken === null) {
      await context.schedule(alarmKey, now + 30_000, undefined, null, undefined, undefined, "announcement");
      return "retain";
    }
    try {
      now = Date.now();
      state = parseAnnouncementState(await context.storage.get(DISCORD_ANNOUNCEMENT_STATUS_KEY));
      const sendingClaim = state.latest?.status === "sending" ? state.latest : null;
      if (sendingClaim !== null) {
        const freshClaimedAt = Date.parse(sendingClaim.updatedAt);
        if (Number.isFinite(freshClaimedAt) && now - freshClaimedAt < ANNOUNCEMENT_CLAIM_TIMEOUT_MS) {
          await context.schedule(alarmKey, freshClaimedAt + ANNOUNCEMENT_CLAIM_TIMEOUT_MS, undefined, null, undefined, undefined, "announcement");
          return "retain";
        }
        state = await finishUncertain(context, pendingForClaim(sendingClaim), state, now);
        if (sendingClaim.operationId === pending.operationId) return undefined;
      }
    } finally {
      await context.endDiscordReconcileMutation(recoveryToken);
    }
    current = state.latest?.operationId === pending.operationId ? state.latest : null;
  }
  if (state.terminalOperations[pending.operationId] !== undefined ||
      current?.status === "sent" || current?.status === "failed" || current?.status === "skipped" || current?.status === "uncertain") {
    await deletePending(context, pending);
    return undefined;
  }
  const channelName = await context.DB.prepare("SELECT display_name AS displayName FROM channels WHERE channel_id = ?")
    .bind(context.channelId).first<{ displayName: string }>();
  const values = {
    "discord.channel_name": channelName?.displayName ?? pending.login,
    "discord.stream_url": `https://twitch.tv/${pending.login}`,
  };
  let renderedText: string;
  try {
    renderedText = (await context.renderTemplate(pending.announcementText, values, now)).text;
  } catch {
    renderedText = fallbackRenderedText(pending.announcementText, values);
  }
  const roleId = pending.announcementPingRoleId;

  const mention = roleId === null ? "" : `<@&${roleId}> `;
  const content = truncateDiscordContent(`${mention}${renderedText}`, DISCORD_MESSAGE_MAX_LENGTH);
  const body = {
    content,
    allowed_mentions: { parse: [], roles: roleId === null ? [] : [roleId] },
  };

  const mutationToken = await context.beginDiscordReconcileMutation();
  if (mutationToken === null) {
    await context.schedule(alarmKey, Date.now() + 30_000, undefined, null, undefined, undefined, "announcement");
    return "retain";
  }
  try {
    now = Date.now();
    state = parseAnnouncementState(await context.storage.get(DISCORD_ANNOUNCEMENT_STATUS_KEY));
    current = state.latest?.operationId === pending.operationId ? state.latest : null;
    if (state.latest?.status === "sending") {
      const sendingClaim = state.latest;
      const claimedAt = Date.parse(sendingClaim.updatedAt);
      if (Number.isFinite(claimedAt) && now - claimedAt < ANNOUNCEMENT_CLAIM_TIMEOUT_MS) {
        await context.schedule(alarmKey, claimedAt + ANNOUNCEMENT_CLAIM_TIMEOUT_MS, undefined, null, undefined, undefined, "announcement");
        return "retain";
      }
      state = await finishUncertain(context, pendingForClaim(sendingClaim), state, now);
      if (sendingClaim.operationId === pending.operationId) return undefined;
      current = state.latest?.operationId === pending.operationId ? state.latest : null;
    }
    if (state.terminalOperations[pending.operationId] !== undefined || current?.status === "sent" ||
        current?.status === "failed" || current?.status === "skipped" || current?.status === "uncertain") {
      await deletePending(context, pending);
      return undefined;
    }
    const [latestSettings, latestConnection] = await Promise.all([
      settingsForChannel(context),
      getDiscordServerConnection(context.DB, context.channelId),
    ]);
    if (latestSettings === null || !latestSettings.announcementEnabled ||
        latestSettings.announcementChannelId !== pending.announcementChannelId ||
        latestSettings.announcementPingRoleId !== pending.announcementPingRoleId ||
        latestSettings.announcementText !== pending.announcementText || latestConnection === null ||
        latestConnection.guildId !== pending.guildId || latestConnection.connectedAt !== pending.connectedAt) {
      await skipAnnouncement(context, pending, state, "settings_changed", now);
      return undefined;
    }
    if (pending.streamId !== null && state.announcedStreams[pending.streamId] !== undefined) {
      await skipAnnouncement(context, pending, state, "already_announced", now);
      return undefined;
    }
    if (current?.status === "retrying" && current.retryAt !== undefined) {
      const retryAt = Date.parse(current.retryAt);
      if (Number.isFinite(retryAt) && retryAt > now) {
        await context.schedule(alarmKey, retryAt, undefined, null, undefined, undefined, "announcement");
        return "retain";
      }
    }
    const lastPostedAt = state.lastAnnouncement === null ? Number.NaN : Date.parse(state.lastAnnouncement.postedAt);
    if (Number.isFinite(lastPostedAt) && now - lastPostedAt < ANNOUNCEMENT_COOLDOWN_MS) {
      await skipAnnouncement(context, pending, state, "cooldown", now);
      return undefined;
    }

    let channels;
    try {
      channels = await listDiscordTextChannels(context.environment, latestConnection.guildId);
    } catch (error: unknown) {
      return await queueRetry(
        context,
        alarmKey,
        pending,
        state,
        error instanceof DiscordRequestError ? error.retryAfterSeconds : null,
        Date.now(),
      );
    }
    if (!channels.some(({ id }) => id === pending.announcementChannelId)) {
      await finishFailure(context, pending, state, "channel_missing", Date.now());
      return undefined;
    }
    if (roleId !== null) {
      let roles;
      try {
        roles = await listDiscordGuildRoles(context.environment, latestConnection.guildId);
      } catch (error: unknown) {
        return await queueRetry(
          context,
          alarmKey,
          pending,
          state,
          error instanceof DiscordRequestError ? error.retryAfterSeconds : null,
          Date.now(),
        );
      }
      if (!roles.some(({ id }) => id === roleId)) {
        await finishFailure(context, pending, state, "role_missing", Date.now());
        return undefined;
      }
    }

    const claimNow = Date.now();
    const claimedState: DiscordAnnouncementState = {
      ...state,
      latest: {
        operationId: pending.operationId,
        triggerId: pending.triggerId,
        streamId: pending.streamId,
        status: "sending",
        ...(pending.retryCount === undefined ? {} : { retryCount: pending.retryCount }),
        updatedAt: new Date(claimNow).toISOString(),
      },
    };
    await setStatus(context, claimedState);
    let postSettings: DiscordSettings | null;
    let postConnection: Awaited<ReturnType<typeof getDiscordServerConnection>>;
    let ownsMutation: boolean;
    try {
      [postSettings, postConnection] = await Promise.all([
        settingsForChannel(context),
        getDiscordServerConnection(context.DB, context.channelId),
      ]);
      ownsMutation = await context.ownsDiscordReconcileMutation(mutationToken);
    } catch {
      return await queueRetry(context, alarmKey, pending, state, null, Date.now());
    }
    if (!ownsMutation ||
        postSettings === null || !postSettings.announcementEnabled ||
        postSettings.announcementChannelId !== pending.announcementChannelId ||
        postSettings.announcementPingRoleId !== pending.announcementPingRoleId ||
        postSettings.announcementText !== pending.announcementText || postConnection === null ||
        postConnection.guildId !== pending.guildId || postConnection.connectedAt !== pending.connectedAt) {
      await skipAnnouncement(context, pending, state, "settings_changed", Date.now());
      return undefined;
    }
    try {
      await discordApiRequest(context.environment, "POST", `/channels/${encodeURIComponent(postSettings.announcementChannelId)}/messages`, body);
    } catch (error: unknown) {
      if (error instanceof DiscordRequestError && error.status === 429) {
        return await queueRetry(context, alarmKey, pending, state, error.retryAfterSeconds, Date.now());
      }
      if ((error instanceof DiscordRequestError && error.status >= 500 && error.status <= 599) || !(error instanceof DiscordRequestError)) {
        await finishUncertain(context, pending, state, Date.now());
        return undefined;
      }
      const reason = error instanceof DiscordRequestError && error.status === 403 ? "permissions_missing"
        : error instanceof DiscordRequestError && error.status === 404 ? "channel_missing"
          : error instanceof DiscordRequestError ? `discord_http_${String(error.status)}` : "network_error";
      await finishFailure(context, pending, state, reason, Date.now());
      return undefined;
    }

    const postedAt = new Date(Date.now()).toISOString();
    const announcedStreams: Record<string, string> = {
      ...state.announcedStreams,
      ...(pending.streamId === null ? {} : { [pending.streamId]: postedAt }),
    };
    const retentionCutoff = Date.now() - 30 * 24 * 60 * 60_000;
    const retainedStreams = Object.fromEntries(Object.entries(announcedStreams)
      .filter(([, timestamp]) => Date.parse(timestamp) >= retentionCutoff)
      .sort((left, right) => Date.parse(right[1]) - Date.parse(left[1])).slice(0, 100));
    try {
      await setStatus(context, {
        ...state,
        lastAnnouncement: { streamId: pending.streamId, postedAt },
        announcedStreams: retainedStreams,
        terminalOperations: Object.fromEntries(Object.entries({ ...state.terminalOperations, [pending.operationId]: "sent" as const }).slice(-100)),
        latest: {
          operationId: pending.operationId,
          triggerId: pending.triggerId,
          streamId: pending.streamId,
          status: "sent",
          updatedAt: postedAt,
        },
      });
    } catch {
      await context.schedule(alarmKey, claimNow + ANNOUNCEMENT_CLAIM_TIMEOUT_MS, undefined, null, undefined, undefined, "announcement");
      return "retain";
    }
    await deletePending(context, pending);
    return undefined;
  } finally {
    await context.endDiscordReconcileMutation(mutationToken);
  }
};
