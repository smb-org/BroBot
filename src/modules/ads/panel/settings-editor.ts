import "./panel.css";

import { createElement } from "react";
import type { SettingsEditorDefinition, SettingsEditorSpec } from "../../../dashboard/ui";
import type { AdsSettings } from "../contracts";
import { dashboardLanguage } from "../../../dashboard/locale";
import { renderAdBreakText, renderPrewarningText } from "../domain";
import { AdsOverlayCardMarksField, AdsOverlayCardTextField } from "./card-fields";
import { adsSettingsEditorCatalog } from "./locale";

const spec: SettingsEditorSpec<AdsSettings> = {
  sections: [
    { id: "announcements", icon: "tabSettings", fields: [
      { kind: "message", key: "automatic", enabledKey: "automaticEnabled", targetKey: "automaticTarget", preview: (template, values) => template.trim().length === 0 ? "" : renderAdBreakText(template, Number(values["ads.duration"] ?? "90"), dashboardLanguage()) },
      { kind: "message", key: "manual", enabledKey: "manualEnabled", targetKey: "manualTarget", preview: (template, values) => template.trim().length === 0 ? "" : renderAdBreakText(template, Number(values["ads.duration"] ?? "90"), dashboardLanguage()) },
    ] },
    { id: "prewarning", icon: "tabPrewarning", fields: [
      { kind: "number", key: "leadSeconds", min: 30, max: 300, step: 10 },
      { kind: "message", key: "prewarningText", enabledKey: "prewarningTextEnabled", targetKey: "prewarningTarget", preview: (template, values) => renderPrewarningText(template, { "ads.seconds": values["ads.seconds"] ?? "60" }) },
      { kind: "switchCard", key: "overlayCardsEnabled" },
      { kind: "custom", key: "overlayCardMarks", render: (properties) => createElement(AdsOverlayCardMarksField, properties) },
      { kind: "custom", key: "overlayCardText", render: (properties) => createElement(AdsOverlayCardTextField, { ...properties, fieldKey: "overlayCardText", enabledKey: "overlayCardsEnabled" }) },
      { kind: "switchCard", key: "breakOverCardEnabled" },
      { kind: "custom", key: "breakOverCardText", render: (properties) => createElement(AdsOverlayCardTextField, { ...properties, fieldKey: "breakOverCardText", enabledKey: "breakOverCardEnabled" }) },
    ] },
  ],
};

const definition: SettingsEditorDefinition<AdsSettings> = {
  spec,
  locales: { de: adsSettingsEditorCatalog("de"), en: adsSettingsEditorCatalog("en") },
};

export default definition;
