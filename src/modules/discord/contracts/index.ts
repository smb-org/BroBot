import { z } from "zod";

import type { ModuleLanguage, TemplateFields, TemplateVariable } from "../../contract";
import { templateTextLength } from "../../../contracts/template-text-length";

export const DISCORD_MODULE_ID = "discord";
export const DISCORD_LINK_PAGE_PATH = "/discord/link";
export const DISCORD_COMMAND = "!discord";

const DISCORD_SNOWFLAKE_PATTERN =/^[1-9][0-9]{16,19}$/u;
const DEFAULT_DISCORD_ANNOUNCEMENT_TEXT ="Wir sind live mit {title} – {game}! Schau vorbei: {discord.stream_url}";
const DEFAULT_DISCORD_ANNOUNCEMENT_TEXT_EN ="We're live with {title} – {game}! Come watch: {discord.stream_url}";

const discordAnnouncementVariables = {
  channelName: {
    name: "discord.channel_name", group: "event", sample: "Lantern Harbor", maxLength: 100,
    picker: {
      de: { label: "Kanalname", description: "Anzeigename deines Twitch-Kanals", sample: "Laternenhafen" },
      en: { label: "Channel name", description: "Display name of your Twitch channel", sample: "Lantern Harbor" },
    },
  },
  streamUrl: {
    name: "discord.stream_url", group: "event", sample: "https://twitch.tv/lanternharbor", maxLength: 120,
    picker: {
      de: { label: "Stream-Link", description: "Link zu deinem Twitch-Kanal", sample: "https://twitch.tv/lanternharbor" },
      en: { label: "Stream link", description: "Link to your Twitch channel", sample: "https://twitch.tv/lanternharbor" },
    },
  },
} as const satisfies Record<string, TemplateVariable>;

export const DISCORD_ANNOUNCEMENT_TEMPLATE_FIELDS = {
  announcementText: Object.values(discordAnnouncementVariables),
} as const satisfies TemplateFields<DiscordSettings>;

export const discordAnnouncementVariableGroupLabels: Readonly<Record<ModuleLanguage, string>> = {
  de: "Live-Ankündigung",
  en: "Go-live announcement",
};

export const isDiscordSnowflake = (value: string): boolean => DISCORD_SNOWFLAKE_PATTERN.test(value);

export const discordSettingsSchema = z.object({
  chatHintEnabled: z.boolean().default(true),
  announcementEnabled: z.boolean().default(false),
  announcementChannelId: z.string().regex(DISCORD_SNOWFLAKE_PATTERN).nullable().default(null),
  announcementPingRoleId: z.string().regex(DISCORD_SNOWFLAKE_PATTERN).nullable().default(null),
  announcementText: z.string().trim().refine((text) => templateTextLength(text) <= 2000).default(DEFAULT_DISCORD_ANNOUNCEMENT_TEXT),
});

export const discordSettingsForLanguage = (language: ModuleLanguage) => discordSettingsSchema.parse({
  announcementText: language === "en" ? DEFAULT_DISCORD_ANNOUNCEMENT_TEXT_EN : DEFAULT_DISCORD_ANNOUNCEMENT_TEXT,
});

export type DiscordSettings = z.output<typeof discordSettingsSchema>;

export interface DiscordAnnouncementStatus {
  lastAnnouncement: { streamId: string | null; postedAt: string } | null;
  latest: {
    status: "sending" | "retrying" | "sent" | "failed" | "skipped" | "uncertain";
    reason?: string;
    updatedAt: string;
    retryAt?: string;
  } | null;
}

export type DiscordServerConnectionState =
  | "not_connected"
  | "connected"
  | "bot_removed"
  | "permissions_missing"
  | "role_too_low"
  | "could_not_check"
  | "not_available";

export interface DiscordServerConnection {
  channelId: string;
  guildId: string;
  connectedAt: string;
  connectedBy: string;
}

export interface DiscordRoleMappings {
  vip: string | null;
  moderator: string | null;
}

export interface DiscordServerRole {
  id: string;
  name: string;
  position: number;
  permissions: string;
  managed: boolean;
}

export interface DiscordTextChannel {
  id: string;
  name: string;
  type: 0 | 5;
}
