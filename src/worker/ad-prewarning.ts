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
  renderAdCardText,
  renderBreakOverCardText,
  type AdPrewarningDecision,
  type AdsReminderTask,
} from "../modules/ads/domain";
import { ADS_OVERLAY_CARD_TEXT_MAX_LENGTH, adsSettingsForLanguage } from "../modules/ads/contracts";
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

export interface AdPrewarningCompletion {
  breakIdentity: string;
  taskIdentities: readonly string[];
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
  clear: () => Promise<void>;
  /** Persists one completed reminder through the channel object's schedule queue. */
  recordCompletion: (completion: AdPrewarningCompletion) => Promise<void>;
  /** Reconciles from current settings and schedule inside the channel object's schedule queue. */
  reconcileAfterRun?: (
    completion?: AdPrewarningCompletion,
    grantedScopes?: readonly string[],
  ) => Promise<void>;
  /** Reads durable completions for one scheduled break. */
  readCompletedTaskIdentities?: (breakIdentity: string) => Promise<readonly string[]>;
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
  clearAdPrewarning: () => Promise<void>;
  reconcileAdPrewarningAfterRun: (
    completion?: AdPrewarningCompletion,
    grantedScopes?: readonly string[],
  ) => Promise<void>;
  recordAdPrewarningCompletion: (completion: AdPrewarningCompletion) => Promise<void>;
  getAdPrewarningDoneTaskIdentities: (breakIdentity: string) => Promise<readonly string[]>;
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
    clear: async () => { await stub.clearAdPrewarning(); },
    recordCompletion: async (completion) => {
      await stub.recordAdPrewarningCompletion(completion);
    },
    reconcileAfterRun: async (completion, grantedScopes) => {
      await stub.reconcileAdPrewarningAfterRun(completion, grantedScopes);
    },
    readCompletedTaskIdentities: (breakIdentity) => stub.getAdPrewarningDoneTaskIdentities(breakIdentity),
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

/** A transient failure before a reminder output is retried by the shared alarm dispatcher. */
export class AdPrewarningRetryError extends Error {
  constructor(reason: string, readonly retryAfterAt: number | null = null) {
    super(`ad prewarning retryable failure: ${reason}`);
    this.name = "AdPrewarningRetryError";
  }
}

/** Failures before a chat claim/POST are safe to retry without risking duplicate output. */
const isRetryableChatPrePostFailure = (reason: string | null): boolean =>
  reason === "bot_identity_missing" || reason === "app_token_unavailable";

/** Transient schedule-fetch failures are safe to retry through the alarm dispatcher. */
const isRetryableScheduleFailure = (reason: string | null): boolean =>
  reason === "app_token_unavailable" ||
  reason === "rate_limited" || reason === "timeout" || reason === "network_error" ||
  (reason !== null && /^http_5\d\d$/u.test(reason));

const reconcileAfterRun = async (
  scheduler: AdScheduler | null,
  completion?: AdPrewarningCompletion,
  grantedScopes?: readonly string[],
): Promise<void> => await scheduler?.reconcileAfterRun?.(completion, grantedScopes);

const MAX_PREWARNING_RETRY_AFTER_MS = 5 * 60_000;

const boundedRetryAfterAt = (
  retryAfterAt: unknown,
  nowAtMs: number,
  nextDueMarkAtMs: number | null,
): number | null => {
  if (typeof retryAfterAt !== "number" || !Number.isFinite(retryAfterAt) || retryAfterAt <= nowAtMs) return null;
  const latestAllowedAtMs = Math.min(
    nowAtMs + MAX_PREWARNING_RETRY_AFTER_MS,
    nextDueMarkAtMs ?? Number.POSITIVE_INFINITY,
  );
  if (latestAllowedAtMs <= nowAtMs) return null;
  return Math.min(retryAfterAt, latestAllowedAtMs);
};

const nextRemainingAdReminderMarkAt = (
  settings: Parameters<typeof adsReminderTasksForSchedule>[0],
  schedule: AdSchedule | null,
  currentDueAtMs: number,
  completedTaskIdentities: ReadonlySet<string>,
): number | null => schedule === null
  ? null
  : adsReminderTasksForSchedule(settings, schedule)
    .filter((task) => Math.abs(task.dueAtMs - currentDueAtMs) > 2_000)
    .filter((task) => !completedTaskIdentities.has(adsReminderTaskIdentity(task)))
    .sort((left, right) => left.dueAtMs - right.dueAtMs)[0]?.dueAtMs ?? null;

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
    await reconcileAfterRun(scheduler);
    return;
  }
  const settings = configured.settings;
  const remindersEnabled = isMessageEnabled(settings, "prewarningText", "prewarningTextEnabled") || settings.overlayCardsEnabled;
  const nowAtMs = nowMsFrom(now);
  const completedTaskIdentities = new Set<string>();
  let completedBreakIdentity: string | null = null;
  const markTaskCompleted = async (task: AdsReminderTask): Promise<void> => {
    if (completedBreakIdentity !== null && completedBreakIdentity !== task.nextAdAt) return;
    const taskIdentity = adsReminderTaskIdentity(task);
    await scheduler?.recordCompletion({ breakIdentity: task.nextAdAt, taskIdentities: [taskIdentity] });
    if (completedBreakIdentity === null) completedBreakIdentity = task.nextAdAt;
    completedTaskIdentities.add(taskIdentity);
  };
  const completion = (): AdPrewarningCompletion | undefined => completedBreakIdentity === null || completedTaskIdentities.size === 0
    ? undefined
    : { breakIdentity: completedBreakIdentity, taskIdentities: [...completedTaskIdentities] };
  const breakOvers = [...await scheduler?.readBreakOvers?.() ?? []];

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

  if (!remindersEnabled) {
    await reconcileAfterRun(scheduler, completion());
    return;
  }

  const scopeState = await moduleBroadcasterScopeState(environment.DB, channelId, adsModule);
  if (scopeState.missing.length > 0) {
    await writeOne(environment, channelId, triggerId, now, "ads.prewarning.scope_missing", { scope: WARNING_SCOPE });
    await reconcileAfterRun(scheduler, completion(), []);
    return;
  }

  const cachedSchedule = await scheduler?.readSchedule?.() ?? null;
  const cachedDoneTaskIdentities = new Set<string>();
  if (cachedSchedule !== null && cachedSchedule.nextAdAt !== null) {
    for (const identity of await scheduler?.readCompletedTaskIdentities?.(cachedSchedule.nextAdAt) ?? []) {
      cachedDoneTaskIdentities.add(identity);
    }
  }
  const cachedDueTasks = cachedSchedule === null
    ? []
    : adsReminderTasksForSchedule(settings, cachedSchedule)
      .filter((task) => task.dueAtMs <= nowAtMs + 2_000);
  const pendingCachedDueTasks = cachedDueTasks.filter((task) => !cachedDoneTaskIdentities.has(adsReminderTaskIdentity(task)));
  if (cachedDueTasks.length > 0 && pendingCachedDueTasks.length === 0) {
    await reconcileAfterRun(scheduler);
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
      await writeOne(environment, channelId, triggerId, now, "ads.prewarning.scope_missing", { scope: WARNING_SCOPE });
      await reconcileAfterRun(scheduler, completion(), []);
      return;
    }
    const cachedAdStartAtMs = typeof cachedSchedule?.nextAdAt === "string"
      ? Date.parse(cachedSchedule.nextAdAt)
      : Number.NaN;
    const adStartsAtMs = Number.isFinite(cachedAdStartAtMs)
      ? cachedAdStartAtMs
      : scheduledDueAtMs + settings.leadSeconds * 1_000;
    const retryableScheduleFailure = isRetryableScheduleFailure(result.reason) && nowAtMs < adStartsAtMs;
    if (!retryableScheduleFailure) {
      for (const task of pendingCachedDueTasks) await markTaskCompleted(task);
    }
    await writeDiagnostics(environment, channelId, triggerId, now, [scheduleFailureDiagnostic(result)]);
    if (retryableScheduleFailure) {
      const nextDueMarkAtMs = nextRemainingAdReminderMarkAt(
        settings,
        cachedSchedule,
        scheduledDueAtMs,
        cachedDoneTaskIdentities,
      );
      const retryAfterAt = boundedRetryAfterAt(result.detail.retryAfter, nowAtMs, nextDueMarkAtMs);
      throw new AdPrewarningRetryError(result.reason ?? "schedule_fetch_failed", retryAfterAt);
    }
    await reconcileAfterRun(scheduler, completion());
    return;
  }

  // The alarm run has already claimed its deadline, so refresh the cached
  // schedule without rearming from the cache before its decision is applied.
  const currentSchedule = await storeScheduleAndResolveCurrent(scheduler, result.schedule, now, {
    ...(scheduleGeneration === undefined ? {} : { expectedGeneration: scheduleGeneration }),
    reconcileAlarm: false,
  });
  if (currentSchedule === null) {
    await reconcileAfterRun(scheduler, completion());
    return;
  }

  // A snooze can land between the fresh Helix read and a queue or chat write.
  // Re-read the same guarded cache immediately before either output path.
  const freshSchedule = await scheduler?.readSchedule?.() ?? currentSchedule;
  const scheduleStillCurrent = freshSchedule.nextAdAt === currentSchedule.nextAdAt;
  const doneTaskIdentitiesForCurrentBreak = new Set<string>();
  if (freshSchedule.nextAdAt !== null) {
    for (const identity of await scheduler?.readCompletedTaskIdentities?.(freshSchedule.nextAdAt) ?? []) {
      doneTaskIdentitiesForCurrentBreak.add(identity);
    }
  }
  const dueTasks = scheduleStillCurrent
    ? adsReminderTasksForSchedule(settings, freshSchedule).filter((task) => task.dueAtMs <= nowAtMs + 2_000)
      .filter((task) => !doneTaskIdentitiesForCurrentBreak.has(adsReminderTaskIdentity(task)))
    : [];
  const validatedNextAdAt = freshSchedule.nextAdAt;
  const scheduleIsStillCurrent = async (): Promise<boolean> => {
    const latestSchedule = await scheduler?.readSchedule?.() ?? null;
    return latestSchedule === null || latestSchedule.nextAdAt === validatedNextAdAt;
  };
  const cardTasks = dueTasks.filter((task): task is Extract<AdsReminderTask, { kind: "card" }> => task.kind === "card");
  for (const task of cardTasks) {
    if (scheduler?.enqueueOverlayAlert === undefined) {
      await markTaskCompleted(task);
      continue;
    }
    if (!await scheduleIsStillCurrent()) break;
    if (Date.parse(task.nextAdAt) - nowAtMs < MINIMUM_AD_REMINDER_LEAD_MS) {
      await markTaskCompleted(task);
      continue;
    }
    const stream = await readChannelStreamState(environment.DB, channelId);
    if (stream?.state === "offline") {
      await markTaskCompleted(task);
      console.debug("Ad prewarning card skipped while the channel is offline.", { channelId, operationId: task.operationId });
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
    await markTaskCompleted(task);
  }

  // A retry can wake after both the original chat deadline and a later card
  // mark. Use the cached break for a superseded decision, and the current due
  // tasks for an unchanged break.
  // A cached break that has already started is history, not a superseded plan.
  const supersededCache = cachedSchedule !== null && Date.parse(cachedSchedule.nextAdAt ?? "") > nowAtMs
    ? cachedSchedule
    : null;
  const plannedChatTask = supersededCache === null
    ? adsReminderTasksForSchedule(settings, {
      nextAdAt: new Date(scheduledDueAtMs + settings.leadSeconds * 1_000).toISOString(),
      lastAdAt: freshSchedule.lastAdAt,
    }).find((task): task is Extract<AdsReminderTask, { kind: "chat" }> => task.kind === "chat")
    : adsReminderTasksForSchedule(settings, supersededCache)
      .find((task): task is Extract<AdsReminderTask, { kind: "chat" }> => task.kind === "chat");
  const dueChatTask = dueTasks.find((task): task is Extract<AdsReminderTask, { kind: "chat" }> => task.kind === "chat");
  const scheduleWasSuperseded = supersededCache !== null && supersededCache.nextAdAt !== freshSchedule.nextAdAt;
  const chatTask = scheduleWasSuperseded ? plannedChatTask : dueChatTask ?? plannedChatTask;
  const chatCompletionTask = dueChatTask !== undefined && chatTask !== undefined &&
    adsReminderTaskIdentity(dueChatTask) === adsReminderTaskIdentity(chatTask)
    ? dueChatTask
    : undefined;
  const chatAlreadyCompleted = chatTask !== undefined && (scheduleWasSuperseded
    ? cachedDoneTaskIdentities.has(adsReminderTaskIdentity(chatTask))
    : doneTaskIdentitiesForCurrentBreak.has(adsReminderTaskIdentity(chatTask)));
  const diagnostics: ModuleDiagnostic[] = [];
  let retryableFailureReason: string | null = null;
  let retryAfterAt: number | null = null;
  if (chatTask !== undefined && chatTask.dueAtMs <= nowAtMs + 2_000 && !chatAlreadyCompleted) {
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
        async () => await scheduler?.claimPrewarningSend?.(dueChatTask?.dueAtMs ?? scheduledDueAtMs) ?? true,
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
        if (isRetryableChatPrePostFailure(sent.reason)) {
          retryableFailureReason = sent.reason;
          retryAfterAt = boundedRetryAfterAt(
            sent.detail.retryAfter,
            nowAtMs,
            nextRemainingAdReminderMarkAt(
              settings,
              freshSchedule,
              dueChatTask?.dueAtMs ?? scheduledDueAtMs,
              doneTaskIdentitiesForCurrentBreak,
            ),
          );
        }
      }
      if (retryableFailureReason === null && chatCompletionTask !== undefined) {
        await markTaskCompleted(chatCompletionTask);
      }
    } else if (chatCompletionTask !== undefined) {
      await markTaskCompleted(chatCompletionTask);
    }
  }
  if (diagnostics.length > 0) await writeDiagnostics(environment, channelId, triggerId, now, diagnostics);

  // Throwing (rather than just logging above) gets ChannelObject's alarm
  // dispatcher to retry this occurrence through its short prewarning-specific
  // backoff. A retry re-runs this whole function, including the `too_late`
  // check inside `decideAdPrewarning` above -- so retries stop by themselves
  // once the ad has actually started, with no separate attempt counter needed.
  if (retryableFailureReason !== null) {
    throw new AdPrewarningRetryError(retryableFailureReason, retryAfterAt);
  }
  await reconcileAfterRun(scheduler, completion());
};

export const isAdPrewarningTrigger = (subscriptionType: string): boolean =>
  SCHEDULE_TRIGGER_TYPES.has(subscriptionType);
