import type { EventCode, ShoutoutSuppressedReason } from "../../contracts/values";
import { isMessageEnabled } from "../../contracts/message-enabled";
import { hasChatMessage, type ChatOutputTarget, type ModuleAlarmContext, type ModuleDiagnostic, type ModuleEvent, type ModuleExecutionContext, type ModuleResult } from "../contract";
import type { RaidSettings } from "./contracts";
import { decideRaid, renderRaidText } from "./domain";
import type { RaidAlarmPayload, RaidAlarmAction } from "./alarm-contract";

interface RaidSchedulingContext {
  storage?: Pick<ModuleAlarmContext["storage"], "put">;
  scheduleAlarm?: ModuleExecutionContext["scheduleAlarm"];
  resolveDefaultChatTarget?: ModuleExecutionContext["resolveDefaultChatTarget"];
}

const orderedRaidActions = (
  shoutout: Extract<RaidAlarmAction, { kind: "shoutout" }>,
  welcome: Extract<RaidAlarmAction, { kind: "chat" }> | null,
  actionOrder: "shoutout_first" | "welcome_first",
): RaidAlarmAction[] => welcome === null
  ? [shoutout]
  : actionOrder === "welcome_first" ? [welcome, shoutout] : [shoutout, welcome];

const planRaidAlarmKeys = (
  event: ModuleEvent<RaidSettings>,
  actions: readonly RaidAlarmAction[],
): readonly { alarmKey: string; deadline: number; action: RaidAlarmAction }[] => {
  const raidAt = Date.parse(event.eventSubTimestamp ?? event.receivedAt);
  const sourceId = typeof event.payload.from_broadcaster_user_id === "string"
    ? event.payload.from_broadcaster_user_id
    : "unknown";
  const raidId = event.triggerId.trim().length > 0 ? event.triggerId : `${sourceId}:${String(raidAt)}`;
  const firstDelay = (event.settings.firstActionDelaySeconds ?? 0) * 1000;
  const secondDelay = (event.settings.secondActionDelaySeconds ?? 0) * 1000;
  return actions.map((action, index) => {
    const actionName = action.kind === "chat" ? "welcome" : "shoutout";
    return {
      alarmKey: `raid:${raidId}:${actionName}`,
      deadline: raidAt + firstDelay + (index === 0 ? 0 : secondDelay),
      action,
    };
  });
};

const scheduleDelayedActions = async (
  event: ModuleEvent<RaidSettings>,
  result: ModuleResult,
  context: RaidSchedulingContext,
): Promise<ModuleResult> => {
  const firstDelay = event.settings.firstActionDelaySeconds ?? 0;
  const secondDelay = event.settings.secondActionDelaySeconds ?? 0;
  if (firstDelay === 0 && secondDelay === 0) return result;
  const actions = result.actions.filter((action): action is RaidAlarmAction =>
    action.kind === "chat" || action.kind === "shoutout");
  if (actions.length === 0) return result;
  if (context.storage === undefined || context.scheduleAlarm === undefined) {
    throw new Error("Delayed raid actions require module alarm storage and scheduling.");
  }
  const storedActions = await Promise.all(actions.map(async (action): Promise<RaidAlarmAction> => {
    if (action.kind !== "chat" || action.target !== undefined) return action;
    const resolveDefaultChatTarget = context.resolveDefaultChatTarget;
    if (resolveDefaultChatTarget === undefined) {
      throw new Error("Delayed raid welcome actions require the channel's chat target.");
    }
    const target: ChatOutputTarget = await resolveDefaultChatTarget();
    return { ...action, target };
  }));
  for (const planned of planRaidAlarmKeys(event, storedActions)) {
    const payload: RaidAlarmPayload = {
      triggerId: event.triggerId,
      action: planned.action,
      retried: false,
      ...(result.attributions === undefined ? {} : { attributions: result.attributions }),
    };
    await context.storage.put(`action:${planned.alarmKey}`, payload);
    await context.scheduleAlarm("actions", planned.alarmKey, planned.deadline, undefined, null);
  }
  return { actions: [], diagnostics: result.diagnostics, ...(result.attributions === undefined ? {} : { attributions: result.attributions }) };
};

export function processRaid(event: ModuleEvent<RaidSettings>): ModuleResult;
export function processRaid(
  event: ModuleEvent<RaidSettings>,
  render: ((text: string, values: Readonly<Record<string, string | number>>) => Promise<{ text: string; diagnostics: readonly ModuleDiagnostic[] }>) | undefined,
  context?: RaidSchedulingContext,
): Promise<ModuleResult>;
export function processRaid(
  event: ModuleEvent<RaidSettings>,
  render?: (text: string, values: Readonly<Record<string, string | number>>) => Promise<{ text: string; diagnostics: readonly ModuleDiagnostic[] }>,
  context?: RaidSchedulingContext,
): ModuleResult | Promise<ModuleResult> {
  const decision = decideRaid(
    event.payload,
    event.channelId,
    event.subscriptionVariant,
    event.settings.textThreshold,
  );

  if (decision.kind === "outgoing") {
    return {
      actions: [],
      diagnostics: [{
        code: "raid.outgoing" satisfies EventCode,
        detail: { targetChannelId: decision.targetChannelId, viewers: decision.viewers },
      }],
    };
  }

  if (decision.kind === "invalid") {
    return { actions: [], diagnostics: [{ code: "raid.invalid" satisfies EventCode, detail: { reason: decision.reason } }] };
  }

  const messageKey = decision.aboveThreshold ? "textLong" : "textShort";
  const enabledKey = decision.aboveThreshold ? "textLongEnabled" : "textShortEnabled";
  const template = event.settings[messageKey];
  const configuredTarget = (decision.aboveThreshold ? event.settings.textLongTarget : event.settings.textShortTarget) ?? "source_only";
  const chatTarget = configuredTarget === "channel_default" ? undefined : configuredTarget;
  const moduleValues = { channel: decision.sourceChannelName, viewers: decision.viewers };
  const makeResult = (chatText: string, templateDiagnostics: readonly ModuleDiagnostic[] = []): ModuleResult => {
    const shoutoutPossible = event.settings.shoutoutEnabled && decision.viewers >= event.settings.shoutoutThreshold;
    const chatAction = hasChatMessage(chatText)
      ? { kind: "chat" as const, text: chatText, ...(chatTarget === undefined ? {} : { target: chatTarget }) }
      : null;
    if (!shoutoutPossible) {
      return {
        actions: chatAction === null ? [] : [chatAction],
        diagnostics: [...templateDiagnostics, {
          code: "shoutout.suppressed" satisfies EventCode,
          detail: {
            reason: (event.settings.shoutoutEnabled ? "below_threshold" : "disabled") satisfies ShoutoutSuppressedReason,
            viewers: decision.viewers,
            threshold: event.settings.shoutoutThreshold,
          },
        }],
      };
    }

    const shoutoutAction = {
      kind: "shoutout" as const,
      targetChannelId: decision.sourceChannelId,
      targetLogin: decision.sourceChannelLogin,
    };
    return {
      actions: orderedRaidActions(shoutoutAction, chatAction, event.settings.actionOrder ?? "shoutout_first"),
      diagnostics: [...templateDiagnostics, {
        code: "raid.shoutout" satisfies EventCode,
        detail: {
          sourceChannelId: decision.sourceChannelId,
          viewers: decision.viewers,
          threshold: event.settings.shoutoutThreshold,
        },
      }],
    };
  };
  const finish = (result: ModuleResult): ModuleResult | Promise<ModuleResult> => {
    if (context !== undefined) return scheduleDelayedActions(event, result, context);
    if ((event.settings.firstActionDelaySeconds ?? 0) > 0 || (event.settings.secondActionDelaySeconds ?? 0) > 0) {
      if (result.actions.length > 0) throw new Error("Delayed raid actions require a module alarm context.");
    }
    return result;
  };
  if (!isMessageEnabled(event.settings, messageKey, enabledKey) || !hasChatMessage(template)) return finish(makeResult(""));
  if (render !== undefined) return render(template, moduleValues).then(({ text, diagnostics }) => finish(makeResult(text, diagnostics)));
  return finish(makeResult(renderRaidText(template, moduleValues)));
}
