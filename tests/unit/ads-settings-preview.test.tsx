import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { AdsSettings } from "../../src/modules/ads/contracts";
import { adsSettingsForLanguage } from "../../src/modules/ads/contracts";
import { AdsOverlayCardTextField } from "../../src/modules/ads/panel/card-fields";
import { adsSettingsEditorCatalog } from "../../src/modules/ads/panel/locale";

describe("ads card text preview", () => {
  it("renders the first selected mark through the live overlay alert card", () => {
    const settings: AdsSettings = {
      ...adsSettingsForLanguage("en"),
      overlayCardsEnabled: true,
      overlayCardMarks: [4, 1],
      overlayCardText: "Ad break in {ads.minutes} minutes.",
    };
    const catalog = adsSettingsEditorCatalog("en");

    render(<AdsOverlayCardTextField
      fieldKey="overlayCardText"
      enabledKey="overlayCardsEnabled"
      settings={settings}
      value={settings.overlayCardText}
      onChange={vi.fn()}
      disabled={false}
      readOnly={false}
      label={catalog.fields.overlayCardText?.label ?? "Card text"}
      hint={catalog.fields.overlayCardText?.hint ?? ""}
      context={{
        language: "en",
        templateMetadata: { overlayCardText: [{ name: "ads.minutes", description: "Minutes until ads", sample: "5" }] },
        templateMessages: catalog.templateMessages,
        fieldTexts: catalog.fields,
      }}
    />);

    expect(screen.getByRole("status")).toHaveClass("overlay-alert", "overlay-alert--preview");
    expect(screen.getByRole("status")).toHaveTextContent("Ad break in 4 minutes.");
    expect(screen.getByLabelText("Preview")).toContainElement(screen.getByRole("status"));
  });
});
