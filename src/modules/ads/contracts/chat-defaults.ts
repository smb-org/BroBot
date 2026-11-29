/**
 * Default chat texts the bot posts in a channel. Chat templates are channel
 * content, not source text: they stay in the channel's language and are not
 * translated with the code (docs/input/umbau-plan.md, "Chatvorlagen").
 */
export const DEFAULT_AUTOMATIC_TEXT = "Automatische Werbepause: {ads.duration} Sekunden. Bin gleich zurück!";
export const DEFAULT_MANUAL_TEXT = "Werbepause: {ads.duration} Sekunden. Bin gleich zurück!";
export const DEFAULT_PREWARNING_TEXT = "Werbung in {ads.seconds} Sekunden. Bin gleich zurück!";
export const DEFAULT_OVERLAY_CARD_TEXT = "Werbung in {ads.minutes} Minuten. Bin gleich zurück!";
export const DEFAULT_OVERLAY_CARD_TEXT_EN = "Ad break in {ads.minutes} minutes. Be right back!";
export const DEFAULT_BREAK_OVER_CARD_TEXT = "Werbepause vorbei nach {ads.duration} Sekunden. Danke fürs Warten!";
export const DEFAULT_BREAK_OVER_CARD_TEXT_EN = "Ad break over after {ads.duration} seconds. Thanks for waiting!";
