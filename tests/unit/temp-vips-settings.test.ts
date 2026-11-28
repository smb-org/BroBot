import { describe, expect, it } from "vitest";

import { DEFAULT_TEMP_VIPS_SETTINGS, tempVipsSettingsSchema } from "../../src/modules/temp_vips/contracts";
import { tempVipsSettingsEditorCatalog } from "../../src/modules/temp_vips/panel/settings-editor-locale";

describe("temporary VIP settings", () => {
  it("defaults the new options when reading previously saved settings", () => {
    expect(tempVipsSettingsSchema.parse({
      defaultDurationDays: 7,
      maximumDurationDays: 90,
      announceExpiry: true,
    })).toEqual({
      ...DEFAULT_TEMP_VIPS_SETTINGS,
      announceExpiry: true,
    });
  });

  it("accepts only a null or bounded integer concurrent limit", () => {
    expect(tempVipsSettingsSchema.parse({ ...DEFAULT_TEMP_VIPS_SETTINGS, maximumConcurrent: 100 }).maximumConcurrent).toBe(100);
    expect(tempVipsSettingsSchema.safeParse({ ...DEFAULT_TEMP_VIPS_SETTINGS, maximumConcurrent: 0 }).success).toBe(false);
    expect(tempVipsSettingsSchema.safeParse({ ...DEFAULT_TEMP_VIPS_SETTINGS, maximumConcurrent: 101 }).success).toBe(false);
    expect(tempVipsSettingsSchema.safeParse({ ...DEFAULT_TEMP_VIPS_SETTINGS, maximumConcurrent: 2.5 }).success).toBe(false);
  });

  it("provides bilingual labels and hints for the new editor settings", () => {
    for (const language of ["de", "en"] as const) {
      const catalog = tempVipsSettingsEditorCatalog(language);
      expect(catalog.fields.regrantMode?.label.length).toBeGreaterThan(0);
      expect(catalog.fields.regrantMode?.hint.length).toBeGreaterThan(0);
      expect(catalog.fields.regrantMode?.options?.add?.label.length).toBeGreaterThan(0);
      expect(catalog.fields.regrantMode?.options?.replace?.label.length).toBeGreaterThan(0);
      expect(catalog.fields.maximumConcurrent?.label.length).toBeGreaterThan(0);
      expect(catalog.fields.maximumConcurrent?.hint.length).toBeGreaterThan(0);
      expect(catalog.fields.announceExpiry?.label.length).toBeGreaterThan(0);
    }
  });
});
