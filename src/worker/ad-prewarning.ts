import type { EventCode } from "../contracts/values";
import { isMessageEnabled } from "../contracts/message-enabled";
import type { ModuleDiagnostic, ModuleOverlayAlertQueueItem } from "../modules/contract";
import { adsModule } from "../modules/ads";
import {
  adBreakOverOperationId,
  adsReminderTaskIdentity,
  adsReminderTasksForSchedule,
  decideAdBreak,
  decideAdPrewarning,
  MINIMUM_AD_REMINDER_LEAD_MS,
  pendingAdsReminderTasks,
  renderAdCardText,
  renderBreakOverCardText,
  type AdPrewarningDecision,
  type AdsReminderTask,
} from "../modules/ads/domain";
import { ADS_OVERLAY_CARD_TEXT_MAX_LENGTH, adsSettingsForLanguage } from "../modules/ads/contracts";
import type { AdsSettings } from "../modules/ads/contracts";
import {
  getChannelModuleForChannel,
  type ChannelModuleRecord,
} from "./db/channel-modules";
import { moduleBroadcasterScopeState } from "./module-scopes";
import { readChannelStreamState } from "./db/stream-state";
import { sendChatMessage } from "./chat";
import { writeModuleDiagnostics } from "./event-log";
import { getAppAccessToken } from "./app-token";
import { getAdSchedule, type AdSchedule, type AdScheduleResult } from "../modules/ads/adapters/ad-schedule";
import { helixRequest } from "./twitch/helix";

const MODULE_ID = "ads";
const WARNING_SCOPE = "channel:read:ads";
const SCHEDULE_TRIGGER_TYPES = new Set(["stream.online", "channel.ad_break.begin"]);

export interface AdPrewarningEnvironment {
  DB: D1Database;
  TWITCH_CLIENT_ID: string;
  TWITCH_CLIENT_SECRET: string;
  TOKEN_ENCRYPTION_KEYS?: string;
  SESSION_ENCRYPTION_KEYS?: string;
  CHANNEL?: Env["CHANNEL"];
}

export interface AdBreakOverAlarm {
  startedAt: string;
  dueAtMs: number;
  durationSeconds: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const channelLanguage = async (environment: AdPrewarningEnvironment, channelId: string): Promise<"de" | "en"> => {
  const row = await environment.DB.prepare("SELECT language FROM channels WHERE channel_id = ?")
    .bind(channelId).first<{ language: string | null }>();
  return row?.language === "en" ? "en" : "de";
};

/**
 * Alarm access to the channel object.
 *
 * When this flow runs **inside** the Durable Object (from within `alarm()`),
 * its own scheduler must be passed in. A stub to the object's own self would
 * be a self-call: the input gate would queue the request behind the running
 * alarm that is waiting for it — the alarm would never return.
 */
export interface AdScheduler {
  schedule: (dueAtMs: number) => Promise<void>;
  clear: () => Promise<void>;
  /** Replans the shared alarm only while the exact schedule generation is current. */
  replanIfCurrent?: (
    dueAtMs: number | null,
    expected: {
      generation?: number;
      nextAdAt: string | null;
      lastAdAt: string | null;
      handledTaskIdentities?: readonly string[];
    },
  ) => Promise<boolean>;
  /** Store a freshly fetched schedule through the channel object's generation guard. */
  storeSchedule?: (
    schedule: AdSchedule,
    asOf: string,
    options?: { expectedGeneration?: number; reconcileAlarm?: boolean },
  ) => Promise<unknown>;
  readScheduleGeneration?: () => Promise<number>;
  readSchedule?: () => Promise<AdSchedule | null>;
  /** Claim the one external chat send for this due occurrence immediately before POST. */
  claimPrewarningSend?: (scheduledDueAtMs: number) => Promise<boolean>;
  /** Records confirmed output without a Durable Object self-call when run from its alarm. */
  recordSentChatMessage?: (senderId: string, text: string) => Promise<void>;
  readBreakOvers?: () => Promise<readonly AdBreakOverAlarm[]>;
  clearBreakOver?: (startedAt: string) => Promise<void>;
  enqueueOverlayAlert?: (operationId: string, alert: ModuleOverlayAlertQueueItem) => Promise<"enqueued" | "duplicate" | "not_connected">;
}

const nowMsFrom = (now: string): number => {
  const parsed = Date.parse(now);
  return Number.isFinite(parsed) ? parsed : Date.now();
};

const moduleSettings = (record: ChannelModuleRecord | null, language: "de" | "en") => {
  if (record === null || !record.enabled) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(record.settings);
  } catch {
    return null;
  }
  const parsed = (adsModule.settingsReadSchema ?? adsModule.settingsSchema).safeParse({
    ...adsSettingsForLanguage(language),
    ...(isRecord(raw) ? raw : {}),
  });
  return parsed.success ? parsed.data : null;
};

const channelObject = (
  environment: AdPrewarningEnvironment,
  channelId: string,
): {
  scheduleAdPrewarning: (dueAtMs: number) => Promise<void>;
  clearAdPrewarning: () => Promise<void>;
  reconcileAdPrewarningIfCurrent: (
    dueAtMs: number | null,
    expectedGeneration: number,
    expectedSchedule: {
      nextAdAt: string | null;
      lastAdAt: string | null;
      handledTaskIdentities?: readonly string[];
    },
  ) => Promise<boolean>;
  storeAdSchedule: (
    schedule: AdSchedule,
    asOf: string,
    grantedScopes?: readonly string[],
    expectedGeneration?: number,
    reconcileAlarm?: boolean,
  ) => Promise<unknown>;
  getAdScheduleGeneration: () => Promise<number>;
  getCachedAdSchedule: () => Promise<{ schedule: AdSchedule } | null>;
  scheduleAdBreakOver: (startedAt: string, dueAtMs: number, durationSeconds: number) => Promise<void>;
  readAdBreakOvers: () => Promise<readonly AdBreakOverAlarm[]>;
  clearAdBreakOver: (startedAt: string) => Promise<void>;
  enqueueOverlayAlert: (operationId: string, alert: ModuleOverlayAlertQueueItem) => Promise<"enqueued" | "duplicate" | "not_connected">;
} | null => {
  if (environment.CHANNEL === undefined) return null;
  return environment.CHANNEL.get(environment.CHANNEL.idFromName(channelId));
};

export const scheduleAdBreakOverCard = async (
  environment: AdPrewarningEnvironment,
  channelId: string,
  payload: Readonly<Record<string, unknown>>,
  nowAtMs = Date.now(),
): Promise<void> => {
  const decision = decideAdBreak(payload);
  if (decision.kind !== "announce") return;
  const dueAtMs = Date.parse(decision.event.endsAt);
  if (!Number.isFinite(dueAtMs) || dueAtMs - nowAtMs < MINIMUM_AD_REMINDER_LEAD_MS) return;
  const record = await getChannelModuleForChannel(environment.DB, channelId, MODULE_ID);
  const settings = moduleSettings(record, await channelLanguage(environment, channelId));
  if (!settings?.breakOverCardEnabled) return;
  await channelObject(environment, channelId)?.scheduleAdBreakOver(
    decision.event.startedAt,
    dueAtMs,
    decision.event.durationSeconds,
  );
};

const schedulerFor = (
  environment: AdPrewarningEnvironment,
  channelId: string,
  own?: AdScheduler,
): AdScheduler | null => {
  if (own !== undefined) return own;
  const stub = channelObject(environment, channelId);
  if (stub === null) return null;
  return {
    schedule: async (dueAtMs) => { await stub.scheduleAdPrewarning(dueAtMs); },
    clear: async () => { await stub.clearAdPrewarning(); },
    replanIfCurrent: async (dueAtMs, expected) => {
      if (expected.generation === undefined) return false;
      return await stub.reconcileAdPrewarningIfCurrent(dueAtMs, expected.generation, expected);
    },
    readScheduleGeneration: () => stub.getAdScheduleGeneration(),
    readSchedule: async () => (await stub.getCachedAdSchedule())?.schedule ?? null,
    storeSchedule: async (schedule, asOf, options) => {
      if (options === undefined) return await stub.storeAdSchedule(schedule, asOf);
      return await stub.storeAdSchedule(
        schedule,
        asOf,
        undefined,
        options.expectedGeneration,
        options.reconcileAlarm,
      );
    },
    readBreakOvers: () => stub.readAdBreakOvers(),
    clearBreakOver: (startedAt) => stub.clearAdBreakOver(startedAt),
    enqueueOverlayAlert: (operationId, alert) => stub.enqueueOverlayAlert(operationId, alert),
  };
};

const schedule = async (scheduler: AdScheduler | null, dueAtMs: number): Promise<void> => {
  if (!Number.isFinite(dueAtMs)) return;
  await scheduler?.schedule(dueAtMs);
};

const clear = async (scheduler: AdScheduler | null): Promise<void> => {
  await scheduler?.clear();
};

/**
 * A rejected generation means this fetch lost to a newer schedule save. Some
 * adapters historically returned void after awaiting the guarded save, so
 * treat an ambiguous result the same way: only use the fetched value when a
 * successful save is explicit. Otherwise use the object cache or skip.
 */
const storeScheduleAndResolveCurrent = async (
  scheduler: AdScheduler | null,
  schedule: AdSchedule,
  asOf: string,
  options?: { expectedGeneration?: number; reconcileAlarm?: boolean },
): Promise<AdSchedule | null> => {
  if (scheduler?.storeSchedule === undefined) return schedule;
  const stored = await scheduler.storeSchedule(schedule, asOf, options);
  if (stored !== null && stored !== undefined) return schedule;
  return await scheduler.readSchedule?.() ?? null;
};

const writeDiagnostics = async (
  environment: AdPrewarningEnvironment,
  channelId: string,
  triggerId: string,
  now: string,
  diagnostics: readonly ModuleDiagnostic[],
): Promise<void> => {
  await writeModuleDiagnostics(environment.DB, channelId, MODULE_ID, triggerId, null, diagnostics, now);
};

const writeOne = async (
  environment: AdPrewarningEnvironment,
  channelId: string,
  triggerId: string,
  now: string,
  code: EventCode,
  detail: Readonly<Record<string, string | number | boolean | null>> = {},
): Promise<void> => writeDiagnostics(environment, channelId, triggerId, now, [{ code, detail }]);

const scopeMissing = async (
  environment: AdPrewarningEnvironment,
  channelId: string,
  triggerId: string,
  now: string,
  scheduler: AdScheduler | null,
  shouldWriteDiagnostics = true,
): Promise<void> => {
  await clear(scheduler);
  if (shouldWriteDiagnostics) {
    await writeOne(environment, channelId, triggerId, now, "ads.prewarning.scope_missing", { scope: WARNING_SCOPE });
  }
};

const isScopeMissingReason = (reason: string | null): boolean =>
  reason === "unauthorized" || reason === "scope_missing";

const scheduleFailureDiagnostic = (result: AdScheduleResult): ModuleDiagnostic => ({
  code: (isScopeMissingReason(result.reason)
    ? "ads.prewarning.scope_missing"
    : "ads.prewarning.schedule_error") satisfies EventCode,
  detail: { reason: result.reason, ...result.detail },
});

const settingRecord = async (
  environment: AdPrewarningEnvironment,
  channelId: string,
  triggerId: string,
  now: string,
  scheduler: AdScheduler | null,
  shouldWriteDiagnostics = true,
  requireScheduleScope = true,
): Promise<{ record: ChannelModuleRecord; settings: NonNullable<ReturnType<typeof moduleSettings>> } | null> => {
  const record = await getChannelModuleForChannel(environment.DB, channelId, MODULE_ID);
  const settings = moduleSettings(record, await channelLanguage(environment, channelId));
  if (record === null || !record.enabled || settings === null) return null;
  if (requireScheduleScope) {
    const scopeState = await moduleBroadcasterScopeState(environment.DB, channelId, adsModule);
    if (scopeState.missing.length > 0) {
      await scopeMissing(environment, channelId, triggerId, now, scheduler, shouldWriteDiagnostics);
      return null;
    }
  }
  return { record, settings };
};

// Not typed `EventCode`: `decision.reason` includes `"disabled"`, which the
// caller always guards against before `decideAdPrewarning` runs (see
// `settingRecord`'s blank-message checks below), so
// `ads.prewarning.disabled` is unreachable and was never a real code. The
// five reachable suffixes are each in `EVENT_CODES`, checked by
// `tests/unit/event-codes.test.ts` matching this function's real outputs.
const decisionCode = (decision: AdPrewarningDecision): string =>
  decision.kind === "announce" ? ("ads.prewarning.announced" satisfies EventCode) : `ads.prewarning.${decision.reason}`;

const decisionDetail = (decision: AdPrewarningDecision): Readonly<Record<string, string | number | boolean | null>> => {
  if (decision.kind === "announce") return { seconds: decision.seconds, scheduledAt: decision.scheduledAt };
  return decision.detail;
};

/**
 * Failures that happen before the claim/POST (identity or app token
 * unavailable, whether from `sendChatMessage` or from the schedule fetch in
 * `processAdPrewarning`) never touched the external send, so retrying is
 * safe -- callers throw for these to get a short retry instead of
 * ChannelObject's much longer default backoff, which would burn through the
 * (short) prewarning lead time. Anything at or after the claim
 * (`stale_before_send`, `already_attempted`) or an actual Twitch outcome is
 * excluded: that send may already be in flight or done.
 */
const isRetryablePrePostFailure = (reason: string | null): boolean =>
  reason === "bot_identity_missing" || reason === "app_token_unavailable";

const replanFromSchedule = async (
  scheduler: AdScheduler | null,
  settings: Pick<AdsSettings, "leadSeconds" | "prewarningText" | "prewarningTextEnabled" | "overlayCardsEnabled" | "overlayCardMarks" | "overlayCardText">,
  adSchedule: { nextAdAt: string | null; lastAdAt: string | null },
  nowAtMs: number,
  breakOvers: readonly AdBreakOverAlarm[] = [],
  expectedCurrent?: {
    generation?: number;
    nextAdAt: string | null;
    lastAdAt: string | null;
    handledTaskIdentities?: readonly string[];
  },
  handledTaskIdentities: ReadonlySet<string> = new Set(),
): Promise<void> => {
  const reminderAt = pendingAdsReminderTasks(settings, adSchedule, nowAtMs)
    .find((task) => !handledTaskIdentities.has(adsReminderTaskIdentity(task)))?.dueAtMs ?? null;
  const breakOverAt = breakOvers.map(({ dueAtMs }) => dueAtMs)
    .filter((dueAtMs) => dueAtMs - nowAtMs >= MINIMUM_AD_REMINDER_LEAD_MS)
    .sort((left, right) => left - right)[0] ?? null;
  const dueAtMs = reminderAt === null ? breakOverAt : breakOverAt === null ? reminderAt : Math.min(reminderAt, breakOverAt);
  if (expectedCurrent !== undefined) {
    if (scheduler?.replanIfCurrent !== undefined && expectedCurrent.generation !== undefined) {
      await scheduler.replanIfCurrent(dueAtMs, {
        ...expectedCurrent,
        handledTaskIdentities: [...handledTaskIdentities],
      });
      return;
    }
    const [currentGeneration, currentSchedule] = await Promise.all([
      scheduler?.readScheduleGeneration?.(),
      scheduler?.readSchedule?.(),
    ]);
    if (expectedCurrent.generation !== undefined && currentGeneration !== undefined &&
        currentGeneration !== expectedCurrent.generation) return;
    if (currentSchedule !== undefined && (
      (currentSchedule?.nextAdAt ?? null) !== expectedCurrent.nextAdAt ||
      (currentSchedule?.lastAdAt ?? null) !== expectedCurrent.lastAdAt
    )) return;
  }
  if (dueAtMs === null) await clear(scheduler);
  else await schedule(scheduler, dueAtMs);
};

/** Fetches the schedule on an EventSub occasion and sets the prewarning alarm. */
export const refreshAdPrewarning = async (
  environment: AdPrewarningEnvironment,
  channelId: string,
  triggerId: string,
  now: string,
  fetcher: typeof fetch = fetch,
  alreadyFetchedSchedule?: AdScheduleResult,
  shouldWriteDiagnostics = true,
): Promise<void> => {
  const scheduler = schedulerFor(environment, channelId);
  const configured = await settingRecord(environment, channelId, triggerId, now, scheduler, shouldWriteDiagnostics);
  if (configured === null) {
    await clear(scheduler);
    return;
  }
  const remindersEnabled = isMessageEnabled(configured.settings, "prewarningText", "prewarningTextEnabled") ||
    configured.settings.overlayCardsEnabled;
  if (!remindersEnabled) await clear(scheduler);

  const scheduleGeneration = await scheduler?.readScheduleGeneration?.();
  const result = alreadyFetchedSchedule ?? await getAdSchedule(
    environment as unknown as Env,
    channelId,
    now,
    getAppAccessToken,
    helixRequest,
    fetcher,
  );
  if (!result.fetched || result.schedule === null) {
    if (remindersEnabled && isScopeMissingReason(result.reason)) {
      await scopeMissing(environment, channelId, triggerId, now, scheduler, shouldWriteDiagnostics);
    } else if (remindersEnabled) {
      if (shouldWriteDiagnostics) {
        await writeDiagnostics(environment, channelId, triggerId, now, [scheduleFailureDiagnostic(result)]);
      }
    }
    return;
  }
  // EventSub fetches happen outside the ChannelObject's schedule refresh path.
  // Persist the fetched value there before touching its alarm so a subsequent
  // panel read cannot reconcile an older cached schedule over this one.
  const storedByChannelObject = scheduler?.storeSchedule !== undefined;
  const currentSchedule = storedByChannelObject
    ? await storeScheduleAndResolveCurrent(scheduler, result.schedule, now, {
      ...(scheduleGeneration === undefined ? {} : { expectedGeneration: scheduleGeneration }),
    })
    : result.schedule;
  if (currentSchedule === null) return;
  if (currentSchedule.nextAdAt === null) {
    if (!storedByChannelObject) await clear(scheduler);
    if (remindersEnabled && shouldWriteDiagnostics) {
      await writeOne(environment, channelId, triggerId, now, "ads.prewarning.no_schedule");
    }
    return;
  }

  if (!remindersEnabled) return;
  if (!storedByChannelObject) {
    await replanFromSchedule(scheduler, configured.settings, currentSchedule, nowMsFrom(now));
  }
};

/** Runs the due prewarning after a fresh schedule fetch. */
export const processAdPrewarning = async (
  environment: AdPrewarningEnvironment,
  channelId: string,
  scheduledDueAtMs: number,
  triggerId = `werbung-vorwarnung:${crypto.randomUUID()}`,
  now = new Date().toISOString(),
  fetcher: typeof fetch = fetch,
  ownScheduler?: AdScheduler,
): Promise<void> => {
  const scheduler = schedulerFor(environment, channelId, ownScheduler);
  const configured = await settingRecord(environment, channelId, triggerId, now, scheduler, true, false);
  if (configured === null) {
    const staleBreakOvers = [...await scheduler?.readBreakOvers?.() ?? []];
    for (const breakOver of staleBreakOvers) await scheduler?.clearBreakOver?.(breakOver.startedAt);
    await clear(scheduler);
    return;
  }
  const settings = configured.settings;
  const remindersEnabled = isMessageEnabled(settings, "prewarningText", "prewarningTextEnabled") || settings.overlayCardsEnabled;
  const nowAtMs = nowMsFrom(now);
  let breakOvers = [...await scheduler?.readBreakOvers?.() ?? []];

  for (const breakOver of breakOvers.filter(({ dueAtMs }) => dueAtMs <= nowAtMs)) {
    if (settings.breakOverCardEnabled && scheduler?.enqueueOverlayAlert !== undefined) {
      const operationId = adBreakOverOperationId(breakOver.startedAt);
      const stream = await readChannelStreamState(environment.DB, channelId);
      if (stream?.state === "offline") {
        console.debug("Ad break-over card skipped while the channel is offline.", { channelId, operationId });
      } else {
        await scheduler.enqueueOverlayAlert(operationId, {
          text: renderBreakOverCardText(settings.breakOverCardText, breakOver.durationSeconds).slice(0, ADS_OVERLAY_CARD_TEXT_MAX_LENGTH),
          durationSeconds: 5,
          volumePercent: 0,
        });
      }
    }
    await scheduler?.clearBreakOver?.(breakOver.startedAt);
  }
  breakOvers = [...await scheduler?.readBreakOvers?.() ?? []];

  if (!remindersEnabled) {
    await replanFromSchedule(scheduler, settings, { nextAdAt: null, lastAdAt: null }, nowAtMs, breakOvers);
    return;
  }

  const scopeState = await moduleBroadcasterScopeState(environment.DB, channelId, adsModule);
  if (scopeState.missing.length > 0) {
    await scopeMissing(environment, channelId, triggerId, now, scheduler);
    return;
  }

  const scheduleGeneration = await scheduler?.readScheduleGeneration?.();
  const result = await getAdSchedule(
    environment as unknown as Env,
    channelId,
    now,
    getAppAccessToken,
    helixRequest,
    fetcher,
  );
  if (!result.fetched || result.schedule === null) {
    if (isScopeMissingReason(result.reason)) {
      await scopeMissing(environment, channelId, triggerId, now, scheduler);
      const remainingBreakOvers = [...await scheduler?.readBreakOvers?.() ?? []];
      await replanFromSchedule(scheduler, settings, { nextAdAt: null, lastAdAt: null }, nowAtMs, remainingBreakOvers);
      return;
    } else {
      await writeDiagnostics(environment, channelId, triggerId, now, [scheduleFailureDiagnostic(result)]);
      // Same short-retry treatment as the pre-POST failures below: this
      // fetch never reached the ad break's chat send, so retrying is safe
      // until the planned ad break starts; after that a warning is pointless.
      const adStartsAtMs = scheduledDueAtMs + configured.settings.leadSeconds * 1000;
      if (result.reason !== null && isRetryablePrePostFailure(result.reason) && Date.parse(now) < adStartsAtMs) {
        throw new Error(`ad prewarning retryable failure: ${result.reason}`);
      }
    }
    const cachedSchedule = await scheduler?.readSchedule?.() ?? null;
    await replanFromSchedule(scheduler, settings, cachedSchedule ?? { nextAdAt: null, lastAdAt: null }, nowAtMs, breakOvers);
    return;
  }

  // The alarm run has already claimed its deadline, so refresh the cached
  // schedule without rearming from the cache before its decision is applied.
  const currentSchedule = await storeScheduleAndResolveCurrent(scheduler, result.schedule, now, {
    ...(scheduleGeneration === undefined ? {} : { expectedGeneration: scheduleGeneration }),
    reconcileAlarm: false,
  });
  if (currentSchedule === null) {
    await replanFromSchedule(scheduler, settings, { nextAdAt: null, lastAdAt: null }, nowAtMs, breakOvers);
    return;
  }

  // A snooze can land between the fresh Helix read and a queue or chat write.
  // Re-read the same guarded cache immediately before either output path.
  const freshSchedule = await scheduler?.readSchedule?.() ?? currentSchedule;
  const scheduleStillCurrent = freshSchedule.nextAdAt === currentSchedule.nextAdAt;
  const dueTasks = scheduleStillCurrent
    ? adsReminderTasksForSchedule(settings, freshSchedule).filter((task) => Math.abs(task.dueAtMs - scheduledDueAtMs) <= 2_000)
    : [];
  const validatedNextAdAt = freshSchedule.nextAdAt;
  const validatedScheduleGeneration = await scheduler?.readScheduleGeneration?.();
  const scheduleIsStillCurrent = async (): Promise<boolean> => {
    const latestSchedule = await scheduler?.readSchedule?.() ?? null;
    return latestSchedule === null || latestSchedule.nextAdAt === validatedNextAdAt;
  };
  const cardTasks = dueTasks.filter((task): task is Extract<AdsReminderTask, { kind: "card" }> => task.kind === "card");
  const handledTaskIdentities = new Set<string>();
  for (const task of cardTasks) {
    if (scheduler?.enqueueOverlayAlert === undefined) continue;
    if (!await scheduleIsStillCurrent()) break;
    const stream = await readChannelStreamState(environment.DB, channelId);
    if (stream?.state === "offline") {
      console.debug("Ad prewarning card skipped while the channel is offline.", { channelId, operationId: task.operationId });
      handledTaskIdentities.add(adsReminderTaskIdentity(task));
      continue;
    }
    await scheduler.enqueueOverlayAlert(task.operationId, {
      text: renderAdCardText(settings.overlayCardText, task.minutes, {
        seconds: Math.max(0, Math.round((Date.parse(task.nextAdAt) - nowAtMs) / 1_000)),
        duration: freshSchedule.duration ?? 15,
      }).slice(0, ADS_OVERLAY_CARD_TEXT_MAX_LENGTH),
      durationSeconds: 5,
      volumePercent: 0,
    });
    handledTaskIdentities.add(adsReminderTaskIdentity(task));
  }

  // The chat decision always runs against the planned occurrence, so a snooze is recorded as `rescheduled`.
  const plannedSchedule = {
    nextAdAt: new Date(scheduledDueAtMs + settings.leadSeconds * 1_000).toISOString(),
    lastAdAt: freshSchedule.lastAdAt,
  };
  const chatTask = adsReminderTasksForSchedule(settings, plannedSchedule)
    .find((task): task is Extract<AdsReminderTask, { kind: "chat" }> =>
      task.kind === "chat" && Math.abs(task.dueAtMs - scheduledDueAtMs) <= 2_000);
  const dueChatTask = dueTasks.find((task): task is Extract<AdsReminderTask, { kind: "chat" }> => task.kind === "chat");
  const diagnostics: ModuleDiagnostic[] = [];
  let retryableFailureReason: string | null = null;
  if (chatTask !== undefined) {
    const decision = decideAdPrewarning({
      settings,
      scopeAvailable: true,
      nowAtMs,
      plannedAtMs: Date.parse(chatTask.nextAdAt),
      schedule: freshSchedule,
    });
    diagnostics.push({ code: decisionCode(decision), detail: decisionDetail(decision) });
    if (decision.kind === "announce") {
      // sendChatMessage still awaits bot identity and an access token before
      // its own POST, so a snooze can land after the recheck above but before
      // that call goes out. stillValid re-reads the cache one more time right
      // before the POST -- the smallest remaining window (see the `ponytail:`
      // note on sendChatMessage's `stillValid` parameter).
      const sent = await sendChatMessage(
        environment,
        channelId,
        decision.text,
        undefined,
        fetcher,
        scheduleIsStillCurrent,
        async () => await scheduler?.claimPrewarningSend?.(scheduledDueAtMs) ?? true,
        [],
        undefined,
        settings.prewarningTarget,
        undefined,
        scheduler?.recordSentChatMessage,
      );
      if (sent.truncated) {
        diagnostics.push({ code: "template_truncated" satisfies EventCode, detail: { current: decision.text.length } });
      }
      if (sent.sent) {
        diagnostics.push({ code: "host.chat.sent" satisfies EventCode, detail: sent.detail });
      } else if (sent.reason === "stale_before_send") {
        diagnostics.push({ code: "host.chat.skipped" satisfies EventCode, detail: sent.detail });
      } else if (sent.reason === "already_attempted") {
        diagnostics.push({ code: "host.chat.skipped" satisfies EventCode, detail: { reason: sent.reason } });
      } else {
        diagnostics.push({ code: "host.chat.failed" satisfies EventCode, detail: { reason: sent.reason, ...sent.detail } });
        if (isRetryablePrePostFailure(sent.reason)) retryableFailureReason = sent.reason;
      }
      if (retryableFailureReason === null && dueChatTask !== undefined) {
        handledTaskIdentities.add(adsReminderTaskIdentity(dueChatTask));
      }
    }
  }
  if (diagnostics.length > 0) await writeDiagnostics(environment, channelId, triggerId, now, diagnostics);
  // A retryable failure keeps the claimed entry so ChannelObject's short retry backoff applies; the retry replans.
  if (retryableFailureReason === null) await replanFromSchedule(scheduler, settings, freshSchedule, nowAtMs, breakOvers, {
    ...(validatedScheduleGeneration === undefined ? {} : { generation: validatedScheduleGeneration }),
    nextAdAt: freshSchedule.nextAdAt,
    lastAdAt: freshSchedule.lastAdAt,
  }, handledTaskIdentities);

  // Throwing (rather than just logging above) gets ChannelObject's alarm
  // dispatcher to retry this occurrence through its short prewarning-specific
  // backoff. A retry re-runs this whole function, including the `too_late`
  // check inside `decideAdPrewarning` above -- so retries stop by themselves
  // once the ad has actually started, with no separate attempt counter needed.
  if (retryableFailureReason !== null) {
    throw new Error(`ad prewarning retryable failure: ${retryableFailureReason}`);
  }
};

export const isAdPrewarningTrigger = (subscriptionType: string): boolean =>
  SCHEDULE_TRIGGER_TYPES.has(subscriptionType);
