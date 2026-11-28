import { ADS_COUNTDOWN_ELEMENT_KIND } from "./kinds";
import { adsCountdownLabels } from "./countdown-locale";
import type { JsonObject, ModuleLanguage } from "../../contract";
import { parseModuleOverlayConfig } from "../../contract";

const editorLabels = { de: adsCountdownLabels("de"), en: adsCountdownLabels("en") };
const adsCountdownElement = {
  kind: ADS_COUNTDOWN_ELEMENT_KIND,
  configVersion: 3,
  defaultSize: { width: 300, height: 96 },
  defaultConfig: { showSnoozeInfo: false, timerStyle: "text" },
  previewState: (_config: JsonObject, _language: ModuleLanguage, now: number): JsonObject => ({
    nextAdAt: new Date(now + 150_000).toISOString(),
    duration: 180,
    snoozeCount: 2,
    snoozeRefreshAt: null,
    serverNow: new Date(now).toISOString(),
    isSample: true,
  }),
  editorLabel: { de: editorLabels.de.editorLabel, en: editorLabels.en.editorLabel },
  editorDescription: { de: editorLabels.de.editorDescription, en: editorLabels.en.editorDescription },
  editorModuleLabel: { de: editorLabels.de.editorModuleLabel, en: editorLabels.en.editorModuleLabel },
  parseConfig: (raw: unknown) => parseModuleOverlayConfig(raw, (config) => {
    if (Object.keys(config).some((key) => key !== "showSnoozeInfo" && key !== "timerStyle")) return null;
    const showSnoozeInfo = config.showSnoozeInfo;
    if (showSnoozeInfo !== undefined && typeof showSnoozeInfo !== "boolean") return null;
    const timerStyle = config.timerStyle;
    if (timerStyle !== undefined && timerStyle !== "text" && timerStyle !== "ring" && timerStyle !== "bar") return null;
    return { showSnoozeInfo: showSnoozeInfo === true, timerStyle: timerStyle ?? "text" };
  }),
  load: () => import("./countdown"),
  editor: () => import("./countdown-editor"),
};

// This client-safe declaration is shared with the dashboard and overlay
// registries. Server-only initial state is added by the ads module itself.
export const adsOverlayElements = [{
  ...adsCountdownElement,
  kind: ADS_COUNTDOWN_ELEMENT_KIND as `${string}.${string}`,
}];
