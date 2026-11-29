import { describe, expect, it } from "vitest";

import type { BotModule, JsonObject, ModuleOverlayElementDefinition } from "../../src/modules/contract";
import { adsModule } from "../../src/modules/ads";
import { chatVotingModule } from "../../src/modules/chat_voting";
import { textLibraryModule } from "../../src/modules/text_library";
import { MODULES, validateModuleOverlayElements } from "../../src/modules/registry";
import { MODULE_OVERLAY_ELEMENTS, moduleOverlayElementKindForMessage, moduleOverlayMessageRequiresStateReload, overlayElementSupportsWidth } from "../../src/modules/overlay-element-registry";

const moduleWithElements = (id: string, kinds: readonly string[]): BotModule => ({
  id,
  navigationCategory: "twitch",
  settingsSchema: { parse: (value: unknown) => value } as never,
  defaultSettings: {},
  overlayElements: kinds.map((kind): ModuleOverlayElementDefinition => ({
    kind: kind as `${string}.${string}`,
    configVersion: 1,
    defaultSize: { width: 200, height: 80 },
    defaultConfig: {},
    parseConfig: (raw) => typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? raw as JsonObject
      : null,
    load: () => Promise.resolve({ default: () => null }),
  })),
});

describe("module overlay element declarations", () => {
  it("enables width for text and tally elements while fixed layouts stay intrinsic", () => {
    expect(MODULE_OVERLAY_ELEMENTS.filter(({ definition }) => definition.resizableWidth === true)
      .map(({ definition }) => definition.kind).sort((a, b) => a.localeCompare(b)))
      .toEqual(["chat_voting.tally", "text_library.block", "votekick.tally"]);
    expect(overlayElementSupportsWidth("variable")).toBe(true);
    expect(overlayElementSupportsWidth("song_requests.now_playing")).toBe(false);
    expect(overlayElementSupportsWidth("emote_slots.slot")).toBe(false);
  });

  it("rejects kinds that are not prefixed with their module id", () => {
    expect(() => { validateModuleOverlayElements([moduleWithElements("ads", ["clips.countdown"])]); })
      .toThrow(/prefixed/u);
  });

  it("rejects duplicate kinds across module declarations", () => {
    expect(() => { validateModuleOverlayElements([
      moduleWithElements("ads", ["ads.countdown"]),
      moduleWithElements("ads", ["ads.countdown"]),
    ]); }).toThrow(/unique/u);
  });

  it("declares a lazy countdown element with a neutral default config", () => {
    const countdown = adsModule.overlayElements?.find(({ kind }) => kind === "ads.countdown");

    expect(countdown).toMatchObject({
      kind: "ads.countdown",
      configVersion: 3,
      defaultSize: { width: 300, height: 96 },
      defaultConfig: { showSnoozeInfo: false, timerStyle: "text" },
    });
    expect(typeof countdown?.parseConfig).toBe("function");
    expect(typeof countdown?.load).toBe("function");
    expect(typeof countdown?.initialState).toBe("function");
    expect(countdown?.parseConfig({})).toEqual({ showSnoozeInfo: false, timerStyle: "text" });
    expect(countdown?.parseConfig({ showSnoozeInfo: true })).toMatchObject({ showSnoozeInfo: true });
    expect(countdown?.parseConfig({ showSnoozeInfo: "yes" })).toBeNull();
    expect(countdown?.parseConfig({ html: "<b>unsafe</b>" })).toBeNull();
  });

  it("declares a lazy chat voting tally with a bounded display config", () => {
    const tally = chatVotingModule.overlayElements?.find(({ kind }) => kind === "chat_voting.tally");

    expect(tally).toMatchObject({
      kind: "chat_voting.tally",
      configVersion: 1,
      defaultSize: { width: 480, height: 240 },
      defaultConfig: { layout: "bars", showPercent: true, showCountdown: true, useVoteColors: true, hideAfterCloseSeconds: 15 },
    });
    expect(tally?.parseConfig({ layout: "strip", showPercent: false, hideAfterCloseSeconds: 0 }))
      .toEqual({ layout: "strip", showPercent: false, showCountdown: true, useVoteColors: true, hideAfterCloseSeconds: 0 });
    expect(tally?.parseConfig({ width: 320 })).toEqual({
      layout: "bars", showPercent: true, showCountdown: true, useVoteColors: true, hideAfterCloseSeconds: 15, width: 320,
    });
    expect(tally?.parseConfig({})).not.toHaveProperty("width");
    expect(tally?.parseConfig({ showCountdown: false })).toMatchObject({ showCountdown: false });
    expect(tally?.parseConfig({ width: 199 })).toBeNull();
    expect(tally?.parseConfig({ width: 1921 })).toBeNull();
    expect(tally?.parseConfig({ hideAfterCloseSeconds: 121 })).toBeNull();
    expect(tally?.parseConfig({ html: "unsafe" })).toBeNull();
    expect(tally?.previewState?.({}, "en", Date.parse("2030-01-01T00:00:00.000Z"))).toMatchObject({
      title: "What should we eat today?",
      closesAt: "2030-01-01T00:02:00.000Z",
      requestedDurationSeconds: 120,
    });
    expect(tally?.mergeRealtimeState).toBeTypeOf("function");
  });

  it("declares a lazy quiz session element for phase and result messages", () => {
    const quiz = MODULES.find(({ id }) => id === "quiz")?.overlayElements?.find(({ kind }) => kind === "quiz.session");

    expect(quiz).toMatchObject({
      kind: "quiz.session",
      configVersion: 1,
      defaultSize: { width: 640, height: 360 },
      defaultConfig: { showQuestionProgress: true, showPercent: true },
      mergeRealtimeStateOnModuleMessages: ["modul.quiz.phase", "modul.quiz.results", "modul.quiz.cancel"],
    });
    expect(quiz?.parseConfig({ showPercent: false })).toEqual({ showQuestionProgress: true, showPercent: false, correctColor: "#32ca88" });
    expect(quiz?.parseConfig({ unsafe: true })).toBeNull();
    expect(quiz?.initialStateFromSnapshot).toBeTypeOf("function");
    expect(quiz?.load).toBeTypeOf("function");
    expect(quiz?.editor).toBeTypeOf("function");
    expect(moduleOverlayElementKindForMessage("modul.quiz.phase")).toBe("quiz.session");
    expect(moduleOverlayElementKindForMessage("modul.quiz.results")).toBe("quiz.session");
    expect(moduleOverlayMessageRequiresStateReload("modul.quiz.phase")).toBe(false);
  });

  it("provides a client loader for every server-registered overlay element", () => {
    const serverElements = MODULES.flatMap((module) => (module.overlayElements ?? []).map(({ kind }) => ({
      moduleId: module.id,
      kind,
    })));
    const clientElements = MODULE_OVERLAY_ELEMENTS.map(({ moduleId, definition }) => ({
      moduleId,
      kind: definition.kind,
    }));

    expect(clientElements).toEqual(serverElements);
    expect(MODULE_OVERLAY_ELEMENTS.every(({ definition }) => typeof definition.load === "function")).toBe(true);
  });

  it("provides a localized sample state for every registered module overlay element", () => {
    for (const { definition } of MODULE_OVERLAY_ELEMENTS) {
      expect(definition.previewState).toBeTypeOf("function");
      expect(definition.previewState?.(definition.defaultConfig, "en", Date.UTC(2026, 8, 27, 20, 15))).not.toEqual({});
      expect(definition.previewState?.(definition.defaultConfig, "de", Date.UTC(2026, 8, 27, 20, 15))).not.toEqual({});
      expect(definition.editorDescription?.en.trim().length).toBeGreaterThan(0);
      expect(definition.editorDescription?.de.trim().length).toBeGreaterThan(0);
    }
  });

  it("invalidates text block overlays after live, game, or template data changes", async () => {
    expect(textLibraryModule.overlayElements?.[0]?.reloadStateOnHostEvents).toContain("template.data.changed");
    const handleEvent = textLibraryModule.handleEvent;
    if (handleEvent === undefined) throw new Error("Text library event handler is missing.");
    for (const subscriptionType of ["channel.update", "stream.online", "stream.offline"]) {
      const result = await handleEvent({
        channelId: "fictional-channel",
        subscriptionType,
        triggerId: "fictional-trigger",
        payload: {},
        settings: {},
        receivedAt: "2026-09-27T12:00:00.000Z",
        actor: null,
        chatStatus: null,
      }, {} as never);
      expect(result.actions).toEqual([{
        kind: "overlay",
        type: "state_changed",
        elementKind: "text_library.block",
        payload: { reason: subscriptionType },
      }]);
    }
  });

  it("declares bootstrap reloads through the generic element registry", () => {
    expect(moduleOverlayMessageRequiresStateReload("modul.text_library.blocks_updated")).toBe(true);
    expect(moduleOverlayMessageRequiresStateReload("modul.text_library.state_changed")).toBe(true);
    expect(moduleOverlayMessageRequiresStateReload("modul.chat_voting.opened")).toBe(true);
    expect(moduleOverlayMessageRequiresStateReload("modul.chat_voting.closed")).toBe(false);
    expect(moduleOverlayMessageRequiresStateReload("modul.chat_voting.tally")).toBe(false);
    expect(moduleOverlayMessageRequiresStateReload("modul.votekick.opened")).toBe(true);
    expect(moduleOverlayMessageRequiresStateReload("modul.votekick.tally")).toBe(false);
    expect(moduleOverlayElementKindForMessage("modul.votekick.tally")).toBe("votekick.tally");
    expect(moduleOverlayMessageRequiresStateReload("modul.unknown.changed")).toBe(false);
  });
});
