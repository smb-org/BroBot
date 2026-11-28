export const adsCountdownLabels = (language: "de" | "en") => language === "de"
  ? {
    editorLabel: "Werbe-Countdown",
    editorDescription: "Zeit bis zur nächsten Werbepause.",
    editorModuleLabel: "Werbung",
    adIn: "Werbung in",
    adRunning: "Werbung läuft",
    snoozesLeft: (count: number) => `${String(count)}× verschiebbar`,
    nextSnoozeIn: "nächster Snooze in",
    snoozeAvailable: "Snooze verfügbar",
    sample: "Beispiel",
    showSnoozeInfo: "Snooze-Info anzeigen",
    timerStyle: "Timer-Stil",
    timerStyles: { text: "Text", ring: "Ring", bar: "Balken" },
  }
  : {
    editorLabel: "Ad countdown",
    editorDescription: "Time until the next ad break.",
    editorModuleLabel: "Ads",
    adIn: "Ad in",
    adRunning: "Ad running",
    snoozesLeft: (count: number) => `${String(count)} snoozes left`,
    nextSnoozeIn: "next snooze in",
    snoozeAvailable: "Snooze available",
    sample: "Sample",
    showSnoozeInfo: "Show snooze info",
    timerStyle: "Timer style",
    timerStyles: { text: "Text", ring: "Ring", bar: "Bar" },
  };
