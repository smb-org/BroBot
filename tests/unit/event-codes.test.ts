import { describe, expect, it } from "vitest";

import { EVENT_CODES } from "../../src/contracts/values";
import { eventText, eventTexts, eventToneEntries } from "../../src/dashboard/locale";

/**
 * `EVENT_CODES` is the closed union `event_log.code` is written from --
 * `dashboard/locale.ts`'s `eventTexts`/`eventToneEntries` are each
 * `Record<EventCode, ...>`, so the compiler already refuses a build where a
 * code here has no label or no tone entry. This test is the runtime
 * belt-and-suspenders `tests/unit/detail-keys.test.ts` uses for detail
 * keys: it catches a value that reached `event_log.code` through an `as`
 * cast instead of the union, which the compiler cannot.
 */
describe("event codes", () => {
  it("gives every event code a label in both languages", () => {
    for (const code of EVENT_CODES) {
      expect(eventTexts.de[code], code).toBeDefined();
      expect(eventTexts.en[code], code).toBeDefined();
    }
  });

  it("gives every event code a tone entry with a word in both languages", () => {
    for (const code of EVENT_CODES) {
      const entry = eventToneEntries[code];
      expect(entry, code).toBeDefined();
      expect(entry.word.de.length, code).toBeGreaterThan(0);
      expect(entry.word.en.length, code).toBeGreaterThan(0);
    }
  });

  it("renders the slot payout lock in both languages with a warning tone", () => {
    const code = "emote_slots.payout_rate_locked";
    expect(eventText(code, { current: 125 }, "de")).toBe("Slot gesperrt: Die Auszahlungsquote liegt über 100 % (aktuell 125 %). Einstellungen anpassen.");
    expect(eventText(code, { current: 125 }, "en")).toBe("Slot locked: the payout rate is above 100 % (currently 125 %). Adjust the settings.");
    expect(eventText(code, {}, "en")).toBe("Slot locked: the payout rate is above 100 %. Adjust the settings.");
    expect(eventToneEntries[code].tone).toBe("warning");
  });

  it("labels cache-only template values that will resolve live when sent", () => {
    const german = eventTexts.de["template.deferred_live"];
    const english = eventTexts.en["template.deferred_live"];

    expect(typeof german).toBe("function");
    expect(typeof english).toBe("function");
    if (typeof german === "function" && typeof english === "function") {
      expect(german({})).toBe("wird beim Senden live ermittelt");
      expect(english({})).toBe("resolved live when sent");
    }
  });

  it("lets no German code through", () => {
    const suspicious = EVENT_CODES.filter((code) => /[äöüÄÖÜß]|unbekannt|fehler|fehlgeschlagen|gesendet|gezeichnet|verdacht|einstufung|entwarnung|ankuendigung|halte(?!d)|aktion|modul(?!e)|unterdrueckt|ungueltig|ausgeloest|deaktiviert|berechtigung|abgekuehlt|vorwarnung|zeitplan|uebersprungen|vollzustimmung/.test(code));
    expect(suspicious).toEqual([]);
  });
});
