import { z } from "zod";

import type { ChatOutputTarget } from "../../contracts/values";
import { emoteSlotsCatalog } from "./locale";
import { isMessageEnabled } from "../../contracts/message-enabled";

export const EMOTE_SLOTS_MODULE_ID = "emote_slots";
export const EMOTE_SLOT_RARITY_WEIGHTS = { normal: 4, rare: 3, epic: 2, legendary: 1 } as const;
export type EmoteSlotRarity = keyof typeof EMOTE_SLOT_RARITY_WEIGHTS;
/** Pair payout of fresh channels and of "reset to defaults" (paired with the rebalanced default table). */
export const DEFAULT_PAIR_PAYOUT_BP = 15_000;
/**
 * Pair payout of saved settings that predate the field: pairs refunded the stake, and those tables were balanced for it.
 * Reading them at 1.5× would push many past 100 % (locked), so legacy settings keep 1×.
 */
export const REFUND_PAIR_PAYOUT_BP = 10_000;
export type EmoteSlotTextKind = "win" | "loss" | "pair" | "jackpot";

const emoteSlotRaritySchema = z.enum(["normal", "rare", "epic", "legendary"]);

const emoteSlotSymbolSchema = z.object({
  id: z.string().trim().min(1).max(48),
  source: z.enum(["emoji", "twitch", "seven_tv"]),
  code: z.string().trim().min(1).max(64),
  twitchId: z.string().trim().min(1).max(64).optional(),
  sevenTvId: z.string().trim().min(1).max(64).optional(),
  name: z.string().trim().min(1).max(80),
  rarity: emoteSlotRaritySchema,
  triple: z.number().int().min(2).max(500),
}).superRefine((symbol, context) => {
  if (symbol.source !== "twitch" && symbol.twitchId !== undefined) {
    context.addIssue({ code: "custom", path: ["twitchId"], message: "non_twitch_symbol_has_twitch_id" });
  }
  if (symbol.source !== "seven_tv" && symbol.sevenTvId !== undefined) {
    context.addIssue({ code: "custom", path: ["sevenTvId"], message: "non_seven_tv_symbol_has_seven_tv_id" });
  }
  if (symbol.source === "seven_tv" && symbol.sevenTvId === undefined) {
    context.addIssue({ code: "custom", path: ["sevenTvId"], message: "seven_tv_symbol_requires_id" });
  }
});

const textTemplateSchema = z.string().max(500);
const pairPayoutBpSchema = z.number().int().min(10_000).max(30_000);
const legacyEmoteSlotSymbolSchema = z.object({
  weight: z.number().int().min(1).max(99),
  isJackpot: z.boolean(),
}).loose();

const emoteSlotSettingsObjectSchema = z.object({
  symbols: z.array(emoteSlotSymbolSchema).min(3).max(12),
  minStake: z.number().int().min(1).max(10_000),
  defaultStake: z.number().int().min(1).max(100_000),
  maxStake: z.number().int().min(1).max(100_000),
  jackpotSeed: z.number().int().min(0).max(1_000_000),
  jackpotShareBp: z.number().int().min(0).max(2_000),
  pairPayoutBp: pairPayoutBpSchema,
  announceJackpot: z.boolean(),
  cooldownSeconds: z.number().int().min(0).max(3_600),
  chatTarget: z.enum(["all_chats", "source_only", "where_asked"]),
  texts: z.object({
    win: textTemplateSchema,
    winEnabled: z.boolean().optional(),
    loss: textTemplateSchema,
    lossEnabled: z.boolean().optional(),
    pair: textTemplateSchema,
    pairEnabled: z.boolean().optional(),
    jackpot: textTemplateSchema,
    jackpotEnabled: z.boolean().optional(),
  }),
});
const emoteSlotSettingsReadObjectSchema = emoteSlotSettingsObjectSchema.extend({
  pairPayoutBp: pairPayoutBpSchema.default(REFUND_PAIR_PAYOUT_BP),
});

const migrateLegacySlotSymbols = (input: unknown): unknown => {
  if (typeof input !== "object" || input === null || Array.isArray(input) || !Array.isArray((input as { symbols?: unknown }).symbols)) return input;
  const settings = input as { symbols: unknown[] } & Record<string, unknown>;
  return {
    ...settings,
    symbols: settings.symbols.map((value) => {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
      const symbol = value as Record<string, unknown>;
      const normalized = { ...symbol };
      delete normalized.weight;
      delete normalized.isJackpot;
      if (symbol.rarity !== undefined) return normalized;
      const legacy = legacyEmoteSlotSymbolSchema.safeParse(symbol);
      if (!legacy.success) return value;
      const rarity = legacy.data.isJackpot ? "legendary"
        : legacy.data.weight >= 4 ? "normal"
          : legacy.data.weight === 3 ? "rare" : "epic";
      return { ...normalized, rarity };
    }),
  };
};

const validateEmoteSlotSettings = (settings: z.output<typeof emoteSlotSettingsObjectSchema>, context: z.RefinementCtx, includeMessages: boolean): void => {
  if (settings.minStake > settings.maxStake) {
    context.addIssue({ code: "custom", path: ["maxStake"], message: "minimum_exceeds_maximum" });
  }
  if (settings.defaultStake < settings.minStake || settings.defaultStake > settings.maxStake) {
    context.addIssue({ code: "custom", path: ["defaultStake"], message: "default_outside_stake_range" });
  }
  const rowIds = new Set<string>();
  const identities = new Set<string>();
  settings.symbols.forEach((symbol, index) => {
    if (rowIds.has(symbol.id)) context.addIssue({ code: "custom", path: ["symbols", index, "id"], message: "symbol_id_duplicate" });
    rowIds.add(symbol.id);
    const identity = symbol.code.toLocaleLowerCase("en-US");
    if (identities.has(identity)) context.addIssue({ code: "custom", path: ["symbols", index, "code"], message: "symbol_duplicate" });
    identities.add(identity);
  });
  if (settings.symbols.filter(({ rarity }) => rarity === "legendary").length !== 1) {
    context.addIssue({ code: "custom", path: ["symbols"], message: "exactly_one_legendary_required" });
  }
  if (includeMessages) {
    for (const kind of ["win", "loss", "pair", "jackpot"] as const) {
      if (isMessageEnabled(settings.texts, kind, `${kind}Enabled`) && settings.texts[kind].trim().length === 0) {
        context.addIssue({ code: "custom", path: ["texts", kind], message: "message_text_missing" });
      }
    }
  }
};

export const emoteSlotSettingsReadSchema = z.preprocess(migrateLegacySlotSymbols, emoteSlotSettingsReadObjectSchema).superRefine((settings, context) => {
  validateEmoteSlotSettings(settings, context, false);
});
export const emoteSlotSettingsSchema = emoteSlotSettingsObjectSchema.superRefine((settings, context) => {
  validateEmoteSlotSettings(settings, context, true);
});

export type EmoteSlotSettings = z.output<typeof emoteSlotSettingsSchema>;
export type EmoteSlotSymbol = EmoteSlotSettings["symbols"][number];
export const emoteSlotChatCopyForLanguage = (language: "de" | "en"): typeof emoteSlotsCatalog.de.chat => emoteSlotsCatalog[language].chat;

const defaultSymbols = (): EmoteSlotSymbol[] => [
  { id: "cherry", source: "emoji", code: "🍒", name: "Cherry", rarity: "normal", triple: 3 },
  { id: "lemon", source: "emoji", code: "🍋", name: "Lemon", rarity: "normal", triple: 3 },
  { id: "bell", source: "emoji", code: "🔔", name: "Bell", rarity: "rare", triple: 5 },
  { id: "star", source: "emoji", code: "⭐", name: "Star", rarity: "epic", triple: 8 },
  { id: "diamond", source: "emoji", code: "💎", name: "Diamond", rarity: "epic", triple: 8 },
  { id: "seven", source: "emoji", code: "7️⃣", name: "Seven", rarity: "legendary", triple: 2 },
];

export const DEFAULT_EMOTE_SLOT_SETTINGS: EmoteSlotSettings = {
  symbols: defaultSymbols(),
  minStake: 15,
  defaultStake: 50,
  maxStake: 500,
  jackpotSeed: 500,
  jackpotShareBp: 700,
  pairPayoutBp: DEFAULT_PAIR_PAYOUT_BP,
  announceJackpot: true,
  cooldownSeconds: 30,
  chatTarget: "where_asked" satisfies ChatOutputTarget,
  texts: {
    win: emoteSlotsCatalog.en.chat.win,
    winEnabled: true,
    loss: emoteSlotsCatalog.en.chat.loss,
    lossEnabled: true,
    pair: emoteSlotsCatalog.en.chat.pair,
    pairEnabled: true,
    jackpot: emoteSlotsCatalog.en.chat.jackpot,
    jackpotEnabled: true,
  },
};

export const emoteSlotDefaultSettingsForLanguage = (language: "de" | "en"): EmoteSlotSettings => {
  const symbols = defaultSymbols();
  const symbolCopy = emoteSlotsCatalog[language].symbols;
  const nameById = {
    cherry: symbolCopy.cherry,
    lemon: symbolCopy.lemon,
    bell: symbolCopy.bell,
    star: symbolCopy.star,
    diamond: symbolCopy.diamond,
    seven: symbolCopy.seven,
  };
  return {
    ...DEFAULT_EMOTE_SLOT_SETTINGS,
    symbols: symbols.map((symbol) => ({ ...symbol, name: nameById[symbol.id as keyof typeof nameById] })),
    texts: {
      win: emoteSlotsCatalog[language].chat.win,
      winEnabled: true,
      loss: emoteSlotsCatalog[language].chat.loss,
      lossEnabled: true,
      pair: emoteSlotsCatalog[language].chat.pair,
      pairEnabled: true,
      jackpot: emoteSlotsCatalog[language].chat.jackpot,
      jackpotEnabled: true,
    },
  };
};
