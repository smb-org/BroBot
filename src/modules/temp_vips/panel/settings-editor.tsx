import "./panel.css";

import { SwitchRow, UnitInput, type SettingsCustomFieldProps, type SettingsEditorDefinition, type SettingsEditorSpec } from "../../../dashboard/ui";
import type { TempVipsSettings } from "../contracts";
import { tempVipsSettingsEditorCatalog } from "./settings-editor-locale";

const maximumConcurrentField = ({ value, onChange, disabled, readOnly, label, hint, error }: SettingsCustomFieldProps<TempVipsSettings>) => {
  const maximum = typeof value === "number" ? value : null;
  const enabled = maximum !== null;
  if (readOnly) return <span>{maximum === null ? "—" : String(maximum)}</span>;
  return <SwitchRow
    label={label}
    ariaLabel={label}
    hint={hint}
    checked={enabled}
    onChange={(next) => { onChange(next ? 1 : null); }}
    disabled={disabled}
    control={<UnitInput
      label={label}
      ariaLabel={label}
      unit="VIPs"
      hideLabel
      value={maximum ?? ""}
      min={1}
      max={100}
      step={1}
      disabled={disabled || !enabled}
      hint=""
      required={enabled}
      {...(error === undefined ? {} : { error })}
      onChange={(next) => { onChange(next === "" ? null : next); }}
    />}
  />;
};

const spec: SettingsEditorSpec<TempVipsSettings> = {
  sections: [
    { id: "settings", icon: "tabSettings", fields: [
      { kind: "number", key: "defaultDurationDays", min: 1, max: 90, step: 1 },
      { kind: "number", key: "maximumDurationDays", min: 1, max: 90, step: 1 },
      { kind: "segment", key: "regrantMode", options: [{ value: "add" }, { value: "replace" }] },
      { kind: "custom", key: "maximumConcurrent", render: maximumConcurrentField },
    ] },
    { id: "messages", icon: "tabMessages", note: "ownershipCaveat", fields: [
      { kind: "switchCard", key: "announceExpiry" },
    ] },
  ],
};

const definition: SettingsEditorDefinition<TempVipsSettings> = {
  spec,
  layout: "columns",
  savePosition: "page-header",
  showTitle: false,
  className: "temp-vips-settings-editor",
  locales: { de: tempVipsSettingsEditorCatalog("de"), en: tempVipsSettingsEditorCatalog("en") },
};

export default definition;
