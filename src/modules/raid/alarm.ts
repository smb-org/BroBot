import type { EventCode } from "../../contracts/values";
import type { ModuleAlarmContext, ModuleDiagnostic } from "../contract";
import type { RaidAlarmAction, RaidAlarmPayload } from "./alarm-contract";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readRaidAction = (value: unknown): RaidAlarmAction | null => {
  if (!isRecord(value)) return null;
  if (value.kind === "chat" && typeof value.text === "string" &&
      (value.target === undefined || value.target === "all_chats" || value.target === "source_only" || value.target === "where_asked")) {
    return {
      kind: "chat",
      text: value.text,
      ...(value.target === undefined ? {} : { target: value.target }),
    };
  }
  if (value.kind === "shoutout" && typeof value.targetChannelId === "string" && value.targetChannelId.length > 0) {
    return {
      kind: "shoutout",
      targetChannelId: value.targetChannelId,
      ...(typeof value.targetLogin === "string" ? { targetLogin: value.targetLogin } : {}),
    };
  }
  return null;
};

const readRaidAlarmPayload = (value: unknown): RaidAlarmPayload | null => {
  if (!isRecord(value) || typeof value.triggerId !== "string" || typeof value.retried !== "boolean") return null;
  const action = readRaidAction(value.action);
  if (action === null) return null;
  return {
    triggerId: value.triggerId,
    action,
    retried: value.retried,
    ...(Array.isArray(value.attributions) && value.attributions.every((entry) => typeof entry === "string")
      ? { attributions: value.attributions }
      : {}),
    ...(typeof value.giveUpAt === "number" && Number.isSafeInteger(value.giveUpAt)
      ? { giveUpAt: value.giveUpAt }
      : {}),
    ...(typeof value.credentialFailureLogged === "boolean"
      ? { credentialFailureLogged: value.credentialFailureLogged }
      : {}),
    ...(typeof value.lastFailureReason === "string" ? { lastFailureReason: value.lastFailureReason } : {}),
  };
};

const moduleEnabled = async (context: ModuleAlarmContext): Promise<boolean> => {
  const row = await context.DB.prepare(
    "SELECT enabled FROM channel_modules WHERE channel_id = ? AND module_id = 'raid'",
  ).bind(context.channelId).first<{ enabled: number }>();
  return row?.enabled === 1;
};

const writeDiagnostic = async (
  context: ModuleAlarmContext,
  triggerId: string,
  diagnostic: ModuleDiagnostic,
): Promise<void> => {
  await context.writeDiagnostics?.(triggerId, [diagnostic], new Date().toISOString());
};

const skippedDiagnostic = (reason: "stream_offline" | "module_disabled", action: "welcome" | "shoutout"): ModuleDiagnostic => ({
  code: "raid.delayed_skipped" satisfies EventCode,
  detail: { reason, action },
});

const chatDiagnostic = (
  result: Awaited<ReturnType<ModuleAlarmContext["sendChat"]>>,
): ModuleDiagnostic | null => {
  if (result.reason === "already_attempted") return null;
  if (result.reason === "channel_paused" || result.reason === "channel_muted") {
    return {
      code: "host.action.suppressed" satisfies EventCode,
      detail: { action: "chat", reason: result.reason },
    };
  }
  if (result.sent) {
    return { code: "host.chat.sent" satisfies EventCode, detail: result.detail ?? {} };
  }
  if (result.reason === "rate_limited") {
    return {
      code: "host.chat.skipped" satisfies EventCode,
      detail: { reason: "automated_output_rate_limited", ...(result.detail ?? {}) },
    };
  }
  return {
    code: "host.chat.failed" satisfies EventCode,
    detail: { reason: result.reason, ...(result.detail ?? {}) },
  };
};

const sendShoutout = async (
  context: ModuleAlarmContext,
  payload: RaidAlarmPayload,
  action: Extract<RaidAlarmAction, { kind: "shoutout" }>,
  alarmKey: string,
): Promise<boolean> => {
  const result = context.sendShoutout === undefined
    ? { sent: false, reason: "twitch_error", detail: { to: action.targetChannelId } }
    : await context.sendShoutout(action.targetChannelId, alarmKey, {
      triggerId: payload.triggerId,
      ...(action.targetLogin === undefined ? {} : { targetLogin: action.targetLogin }),
      retried: payload.retried,
      ...(payload.giveUpAt === undefined ? {} : { giveUpAt: payload.giveUpAt }),
      ...(payload.credentialFailureLogged === undefined ? {} : { credentialFailureLogged: payload.credentialFailureLogged }),
      ...(payload.lastFailureReason === undefined ? {} : { lastFailureReason: payload.lastFailureReason }),
    });
  if (result.reason === "retry_pending") {
    if (result.retryDiagnostic !== undefined) {
      await writeDiagnostic(context, payload.triggerId, {
        code: "host.shoutout.failed" satisfies EventCode,
        detail: {
          cause: result.retryDiagnostic.cause,
          ...result.retryDiagnostic.detail,
          ...(action.targetLogin === undefined ? {} : { toLogin: action.targetLogin }),
          retried: true,
        },
      });
    }
    return false;
  }
  if (result.reason === "already_attempted") return true;
  if (result.reason === "module_disabled" || result.reason === "stream_offline") {
    await writeDiagnostic(context, payload.triggerId, skippedDiagnostic(result.reason, "shoutout"));
    return true;
  }
  if (result.reason === "channel_paused" || result.reason === "channel_muted") {
    await writeDiagnostic(context, payload.triggerId, {
      code: "host.action.suppressed" satisfies EventCode,
      detail: { action: "shoutout", reason: result.reason },
    });
    return true;
  }
  const detail = {
    ...result.detail,
    ...(action.targetLogin === undefined ? {} : { toLogin: action.targetLogin }),
  };
  if (result.sent) {
    await writeDiagnostic(context, payload.triggerId, {
      code: "host.shoutout.sent" satisfies EventCode,
      detail,
    });
    return true;
  }

  // The host records a first cooldown rejection and its retry job atomically with the claim.
  if (result.reason === "rate_limited" && !payload.retried) return true;

  await writeDiagnostic(context, payload.triggerId, {
    code: "host.shoutout.failed" satisfies EventCode,
    detail: {
      cause: result.reason ?? "twitch_error",
      ...detail,
      ...(payload.retried ? { retried: true } : {}),
    },
  });
  return true;
};

export const handleRaidAlarm = async (
  context: ModuleAlarmContext,
  alarmKey: string,
): Promise<void> => {
  const storageKey = `action:${alarmKey}`;
  const payload = readRaidAlarmPayload(await context.storage.get(storageKey));
  if (payload === null) return;

  if (payload.action.kind === "shoutout" && context.recoverShoutoutDiagnostic !== undefined &&
      await context.recoverShoutoutDiagnostic(alarmKey)) {
    await context.storage.delete(storageKey);
    return;
  }

  // Keep the payload intact if either live-state read fails. The host alarm
  // runner can then retry the job without losing an action that never ran.
  const actionName = payload.action.kind === "chat" ? "welcome" : "shoutout";
  if (!await moduleEnabled(context)) {
    await writeDiagnostic(context, payload.triggerId, skippedDiagnostic("module_disabled", actionName));
    await context.storage.delete(storageKey);
    return;
  }
  if (await context.streamState() !== "online") {
    await writeDiagnostic(context, payload.triggerId, skippedDiagnostic("stream_offline", actionName));
    await context.storage.delete(storageKey);
    return;
  }

  if (payload.action.kind === "chat") {
    const stillValid = async (): Promise<boolean> => await moduleEnabled(context) && await context.streamState() === "online";
    const result = await context.sendChat(
      payload.action.text,
      alarmKey,
      payload.attributions ?? [],
      stillValid,
      payload.action.target,
      { automated: false },
    );
    let diagnostic: ModuleDiagnostic | null;
    if (result.reason === "module_disabled") {
      diagnostic = skippedDiagnostic("module_disabled", "welcome");
    } else if (result.reason === "stale_before_send") {
      if (!await moduleEnabled(context)) {
        diagnostic = skippedDiagnostic("module_disabled", "welcome");
      } else if (await context.streamState() !== "online") {
        diagnostic = skippedDiagnostic("stream_offline", "welcome");
      } else {
        diagnostic = chatDiagnostic(result);
      }
    } else {
      diagnostic = chatDiagnostic(result);
    }
    if (diagnostic !== null) await writeDiagnostic(context, payload.triggerId, diagnostic);
    await context.storage.delete(storageKey);
    return;
  }

  if (await sendShoutout(context, payload, payload.action, alarmKey)) {
    await context.storage.delete(storageKey);
  }
};
