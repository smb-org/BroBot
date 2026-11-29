import type { ModuleRouteVariables } from "../contract";
import { isMessageEnabled } from "../../../contracts/message-enabled";
import type { AdsScheduleResponse } from "../contracts";
import { adsSettingsForLanguage, adsSettingsReadSchema } from "../contracts";
import { earliestPendingAdsReminderAt } from "../domain";

const WARNING_SCOPE = "channel:read:ads";

export interface AdPrewarningScheduler {
  schedule: (dueAtMs: number) => Promise<void>;
  clear: () => Promise<void>;
}

interface ChannelModuleSettingsRow {
  enabled: number;
  settings: string;
}

interface AdPrewarningEnvironment extends Omit<Env, "CHANNEL"> {
  CHANNEL?: Env["CHANNEL"];
}

const schedulerFor = (environment: AdPrewarningEnvironment, channelId: string): AdPrewarningScheduler | null => {
  if (environment.CHANNEL === undefined) return null;
  const stub = environment.CHANNEL.get(environment.CHANNEL.idFromName(channelId)) as unknown as {
    scheduleAdPrewarning: (dueAtMs: number) => Promise<void>;
    clearAdPrewarning: () => Promise<void>;
  };
  return {
    schedule: (dueAtMs) => stub.scheduleAdPrewarning(dueAtMs),
    clear: () => stub.clearAdPrewarning(),
  };
};

const clearPrewarning = async (scheduler: AdPrewarningScheduler | null): Promise<void> => {
  await scheduler?.clear();
};

/** Keeps the prewarning alarm in sync with a schedule read for the panel. */
export const refreshAdPrewarningAlarm = async (
  environment: AdPrewarningEnvironment,
  channelId: string,
  schedule: AdsScheduleResponse["schedule"],
  broadcasterHasScope: ModuleRouteVariables["broadcasterHasScope"],
  schedulerOverride?: AdPrewarningScheduler | null,
  grantedScopes?: readonly string[],
  asOf?: string,
  completedTaskIdentities: ReadonlySet<string> = new Set(),
): Promise<void> => {
  const scheduler = schedulerOverride === undefined ? schedulerFor(environment, channelId) : schedulerOverride;
  const row = await environment.DB.prepare(
    `SELECT enabled, settings
       FROM channel_modules
      WHERE channel_id = ? AND module_id = 'ads'`,
  ).bind(channelId).first<ChannelModuleSettingsRow>();
  if (row === null || row.enabled !== 1) {
    await clearPrewarning(scheduler);
    return;
  }

  let rawSettings: unknown;
  try {
    rawSettings = JSON.parse(row.settings);
  } catch {
    await clearPrewarning(scheduler);
    return;
  }
  const language = (await environment.DB.prepare("SELECT language FROM channels WHERE channel_id = ?")
    .bind(channelId).first<{ language: string | null }>())?.language === "en" ? "en" : "de";
  const settings = adsSettingsReadSchema.safeParse({
    ...adsSettingsForLanguage(language),
    ...(typeof rawSettings === "object" && rawSettings !== null && !Array.isArray(rawSettings) ? rawSettings : {}),
  });
  const warningScopeAvailable = grantedScopes === undefined
    ? await broadcasterHasScope(environment.DB, channelId, WARNING_SCOPE)
    : grantedScopes.includes(WARNING_SCOPE);
  const remindersEnabled = settings.success && (isMessageEnabled(settings.data, "prewarningText", "prewarningTextEnabled") || settings.data.overlayCardsEnabled);
  if (!settings.success || !remindersEnabled || !warningScopeAvailable) {
    await clearPrewarning(scheduler);
    return;
  }

  if (schedule.nextAdAt === null) {
    await clearPrewarning(scheduler);
    return;
  }
  const nextAdAtMs = Date.parse(schedule.nextAdAt);
  if (!Number.isFinite(nextAdAtMs)) {
    await clearPrewarning(scheduler);
    return;
  }
  const nowAtMs = asOf === undefined ? Date.now() : Date.parse(asOf);
  const dueAtMs = earliestPendingAdsReminderAt(
    settings.data,
    schedule,
    Number.isFinite(nowAtMs) ? nowAtMs : Date.now(),
    completedTaskIdentities,
  );
  if (dueAtMs === null) await clearPrewarning(scheduler);
  else await scheduler?.schedule(dueAtMs);
};
