import type { ModuleAction } from "../contract";

export const RAID_ACTION_ALARM_HANDLER = "actions";
export const RAID_SHOUTOUT_RETRY_DELAY_MS = 120_000;

export type RaidAlarmAction =
  | Extract<ModuleAction, { kind: "chat" }>
  | { kind: "shoutout"; targetChannelId: string; targetLogin?: string };

export interface RaidAlarmPayload {
  triggerId: string;
  action: RaidAlarmAction;
  retried: boolean;
  attributions?: readonly string[];
}
