import type { CSSProperties, ReactElement } from "react";

import { InspectorFieldRow, TemplateTextField, type SettingsCustomFieldProps, type TemplateTextFieldMessages, type TemplateTextFieldVariable } from "../../../dashboard/ui";
import { OverlayAlertCard } from "../../overlay/AlertCard";
import { ADS_OVERLAY_CARD_TEXT_MAX_LENGTH, type AdsSettings } from "../contracts";
import { renderAdCardText, renderBreakOverCardText } from "../domain";
import { adsSettingsEditorCatalog } from "./locale";

type FieldContext = {
  language?: "de" | "en";
  templateMetadata?: Readonly<Record<string, readonly TemplateTextFieldVariable[]>>;
  templateMessages?: TemplateTextFieldMessages;
  fieldTexts?: Readonly<Record<string, { previewLabel?: string; options?: Readonly<Record<string, { label?: string; description?: string }>> }>>;
};

const contextOf = (value: unknown): FieldContext =>
  typeof value === "object" && value !== null ? value : {};

const previewText = (settings: AdsSettings, key: "overlayCardText" | "breakOverCardText"): string =>
  key === "overlayCardText"
    ? renderAdCardText(settings.overlayCardText, settings.overlayCardMarks[0] ?? 5)
    : renderBreakOverCardText(settings.breakOverCardText, 90);

export const AdsOverlayCardTextField = (props: SettingsCustomFieldProps<AdsSettings> & {
  fieldKey: "overlayCardText" | "breakOverCardText";
  enabledKey: "overlayCardsEnabled" | "breakOverCardEnabled";
}): ReactElement => {
  const context = contextOf(props.context);
  const language = context.language ?? "en";
  const fieldKey = props.fieldKey;
  const languageCatalog = adsSettingsEditorCatalog(language);
  const value = typeof props.value === "string" ? props.value : "";
  const enabled = props.settings[props.enabledKey];
  const fieldCopy = context.fieldTexts?.[fieldKey];
  const variables = context.templateMetadata?.[fieldKey];
  const messages = context.templateMessages;
  const preview = previewText(props.settings, fieldKey);
  const previewLabel = fieldCopy?.previewLabel ?? languageCatalog.fields[fieldKey]?.previewLabel ?? languageCatalog.title;
  const localizedMessages = messages ?? languageCatalog.templateMessages;

  return <div className="ads-card-text-field">
    {props.readOnly ? <InspectorFieldRow label={props.label} help={props.hint}><p className="ads-card-text-field__value">{value}</p></InspectorFieldRow> : <TemplateTextField
      id={`settings-${fieldKey}`}
      name={fieldKey}
      label={props.label}
      hint={props.hint}
      {...(props.error === undefined ? {} : { error: props.error })}
      value={value}
      onChange={(next) => { if (enabled && !props.disabled) props.onChange(next); }}
      maxLength={ADS_OVERLAY_CARD_TEXT_MAX_LENGTH}
      {...(variables === undefined ? {} : { variables })}
      disabled={props.disabled || !enabled}
      required={enabled}
      minRows={2}
      messages={localizedMessages}
    />}
    <div className="ads-card-preview" aria-label={previewLabel}>
      <span className="ads-card-preview__label">{previewLabel}</span>
      <OverlayAlertCard operationId="ads-card-preview" text={preview} style={{ "--overlay-alert-font-size": "32px" } as CSSProperties} preview />
    </div>
  </div>;
};

export const AdsOverlayCardMarksField = (props: SettingsCustomFieldProps<AdsSettings>): ReactElement => {
  const context = contextOf(props.context);
  const marks = Array.isArray(props.value) ? props.value.filter((value): value is number => typeof value === "number") : [];
  const options = context.fieldTexts?.overlayCardMarks?.options ?? {};
  return <InspectorFieldRow label={props.label} help={props.hint}>
    <div className="ads-card-marks" role="group" aria-label={props.label}>
      {[5, 4, 3, 2, 1].map((minutes) => {
        const option = options[String(minutes)];
        const selected = marks.includes(minutes);
        return <button
          key={minutes}
          type="button"
          className="ads-card-marks__option"
          aria-label={option?.description ?? option?.label ?? String(minutes)}
          aria-pressed={selected}
          disabled={props.disabled || props.readOnly || !props.settings.overlayCardsEnabled}
          onClick={() => {
            const next = selected ? marks.filter((mark) => mark !== minutes) : [...marks, minutes];
            props.onChange([...new Set(next)].sort((left, right) => right - left));
          }}
        >{option?.label ?? String(minutes)}</button>;
      })}
    </div>
    {props.error === undefined ? null : <p className="ui-field__error" aria-live="polite">{props.error}</p>}
  </InspectorFieldRow>;
};
