import type { BotModule, ModuleTemplateUsageSource } from "../contract";
import { RAID_TEMPLATE_FIELDS, raidSettingsReadSchema, raidSettingsSchema } from "./contracts";
import { DEFAULT_TEXT_LONG, DEFAULT_TEXT_SHORT } from "./contracts/chat-defaults";
import { processRaid } from "./service";
import { handleRaidAlarm } from "./alarm";
import { RAID_ACTION_ALARM_HANDLER } from "./alarm-contract";
import { settingsVariableReferences } from "../contract";
import { raidTemplateVariableGroupLabels } from "./contracts/template-variable-catalog";
import { raidImmediateActionTexts } from "./action-locale";
import { raidRoutes } from "./routes";

const raidPanelIcon = { paths: ["m4 17 5-10 3 6 2-4 6 8H4Z", "M8 19h8"] } as const;

const templateUsageSources = async (db: D1Database, channelId: string): Promise<readonly ModuleTemplateUsageSource[]> => {
  const row = await db.prepare("SELECT settings FROM channel_modules WHERE channel_id = ? AND module_id = ?")
    .bind(channelId, "raid").first<{ settings: string }>();
  if (row === null) return [];
  let settings: unknown;
  try { settings = JSON.parse(row.settings) as unknown; } catch { return []; }
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) return [];
  return (["textLong", "textShort"] as const).flatMap((field) => {
    const text: unknown = Reflect.get(settings, field);
    return typeof text === "string" ? [{ text, kind: "event" as const, label: `raid.${field}` }] : [];
  });
};

export { processRaid } from "./service";

export const raidModule: BotModule<typeof raidSettingsSchema> = {
  id: "raid",
  navigationCategory: "twitch",
  panelIcon: raidPanelIcon,
  templateVariableGroup: { label: raidTemplateVariableGroupLabels, icon: raidPanelIcon, order: 65 },
  settingsSchema: raidSettingsSchema,
  settingsReadSchema: raidSettingsReadSchema,
  templateFields: RAID_TEMPLATE_FIELDS,
  templateContext: "event",
  templateUsageSources,
  variableReferences: settingsVariableReferences("raid", ["textLong", "textShort"]),
  defaultSettings: {
    shoutoutEnabled: true,
    shoutoutThreshold: 3,
    actionOrder: "shoutout_first",
    firstActionDelaySeconds: 0,
    secondActionDelaySeconds: 0,
    textThreshold: 3,
    textLong: DEFAULT_TEXT_LONG,
    textShort: DEFAULT_TEXT_SHORT,
    textLongTarget: "channel_default",
    textShortTarget: "channel_default",
  },
  eventSubTypes: ["channel.raid"],
  routes: raidRoutes,
  settingsEditor: () => import("./panel/settings-editor"),
  panel: () => import("./panel/state"),
  settingsEditorRelatedParts: ["state"],
  actions: [{
    id: "send-shoutout",
    name: raidImmediateActionTexts.name,
    icon: "shoutout",
    conditions: ["streamLive"],
    requiredRole: "operator",
    content: { presentation: "popover", hideSubmit: true, load: () => import("./panel/action-content") },
    errorMessage: raidImmediateActionTexts.error,
    execute: async ({ channelId, formData }) => {
      const userId = formData.get("userId");
      const login = formData.get("login");
      const displayName = formData.get("displayName");
      if (typeof userId !== "string" || !/^[A-Za-z0-9_-]{1,32}$/u.test(userId) ||
          typeof login !== "string" || !/^[A-Za-z0-9_]{1,25}$/u.test(login) ||
          typeof displayName !== "string" || displayName.trim().length === 0) {
        throw new Error("A resolved Twitch channel is required.");
      }
      await (await import("./panel/immediate-action-service")).sendManualShoutout(channelId, { userId, login, displayName });
    },
  }],
  handleEvent: (event, context) => processRaid(event, context.renderTemplate, context),
  alarms: [{
    key: RAID_ACTION_ALARM_HANDLER,
    handle: handleRaidAlarm,
  }],
};
