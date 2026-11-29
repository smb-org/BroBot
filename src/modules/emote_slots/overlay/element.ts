import type { JsonObject, ModuleLanguage } from "../../contract";
import { DEFAULT_SLOT_OVERLAY_CONFIG, mergeSlotOverlayRealtimeState, parseSlotOverlayConfig, SLOT_OVERLAY_EDITOR_PREVIEW_SPIN_ID } from "./state";
import { emoteSlotOverlayLabels } from "./locale";
import { EMOTE_SLOT_OVERLAY_ELEMENT_KIND } from "./kinds";

const german = emoteSlotOverlayLabels("de");
const english = emoteSlotOverlayLabels("en");

export const emoteSlotOverlayElement = {
  kind: EMOTE_SLOT_OVERLAY_ELEMENT_KIND,
  configVersion: 1,
  defaultSize: { width: 640, height: 160 },
  defaultConfig: DEFAULT_SLOT_OVERLAY_CONFIG,
  hideWhenModuleDisabled: true,
  previewState: (_config: JsonObject, language: ModuleLanguage, now: number): JsonObject => ({
    spinId: SLOT_OVERLAY_EDITOR_PREVIEW_SPIN_ID,
    login: "pixelwanderer",
    language,
    outcome: "win",
    spunAt: new Date(now).toISOString(),
    symbols: [
      { source: "emoji", code: "🍒", rarity: "normal" },
      { source: "emoji", code: "🔔", rarity: "rare" },
      { source: "emoji", code: "🍒", rarity: "normal" },
    ],
    net: 70,
    jackpot: 1_256,
    jackpotHit: false,
  }),
  editorLabel: { de: german.elementLabel, en: english.elementLabel },
  editorDescription: { de: german.editorDescription, en: english.editorDescription },
  editorModuleLabel: { de: german.elementLabel, en: english.elementLabel },
  mergeRealtimeStateOnModuleMessages: ["modul.emote_slots.spin"],
  mergeRealtimeState: mergeSlotOverlayRealtimeState,
  preserveRealtimeStateOnReload: true,
  parseConfig: (raw: unknown) => parseSlotOverlayConfig(raw),
  load: () => import("./slot"),
  editor: () => import("./editor"),
} as const;

export const emoteSlotOverlayElements = [emoteSlotOverlayElement] as const;
