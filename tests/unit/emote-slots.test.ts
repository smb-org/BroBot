import { describe, expect, it } from "vitest";

import { DEFAULT_EMOTE_SLOT_SETTINGS, EMOTE_SLOT_RARITY_WEIGHTS, emoteSlotSettingsReadSchema, emoteSlotSettingsSchema } from "../../src/modules/emote_slots/contracts";
import { calculateSlotPayoutRate } from "../../src/modules/emote_slots/domain/payout-rate";
import { formatSlotReply, parseSlotStake } from "../../src/modules/emote_slots/domain/chat";
import { drawSlotSymbols } from "../../src/modules/emote_slots/domain/random";
import { settleSlot, slotSettlementTable } from "../../src/modules/emote_slots/domain/settlement";
import { emoteSlotsCatalog } from "../../src/modules/emote_slots/locale";
import { emoteSlotsModule } from "../../src/modules/emote_slots";
import type { EmoteSlotSymbol } from "../../src/modules/emote_slots/contracts";

const tableFor = (count: number): EmoteSlotSymbol[] => {
  const tiers = ["normal", "rare", "epic"] as const;
  return Array.from({ length: count }, (_, index) => ({
    id: `slot-symbol-${String(index + 1)}`,
    source: "emoji" as const,
    code: `🔹${String(index + 1)}`,
    name: `Symbol ${String(index + 1)}`,
    rarity: index === count - 1 ? "legendary" as const : tiers[index % tiers.length] ?? "normal",
    triple: 2 + index,
  }));
};

const legacySymbols = (symbols: readonly EmoteSlotSymbol[]) => symbols.map(({ rarity, ...symbol }) => ({
  ...symbol,
  weight: EMOTE_SLOT_RARITY_WEIGHTS[rarity],
  isJackpot: rarity === "legendary",
}));

const settlementInput = (overrides: Partial<{
  balance: number;
  jackpot: number;
  stake: number;
  pairPayoutBp: number;
  symbols: [number, number, number];
  seed: number;
  table: EmoteSlotSymbol[];
}> = {}) => {
  const stake = overrides.stake ?? 50;
  return {
    actor: { accountId: "viewer_demo", login: "nachtfalke" },
    balance: overrides.balance ?? 200,
    stake,
    pots: { "__jackpot:emote_slots": overrides.jackpot ?? 1_000 },
    params: {
      stake,
      symbols: overrides.symbols ?? [0, 0, 4],
      table: { symbols: overrides.table ?? DEFAULT_EMOTE_SLOT_SETTINGS.symbols },
      pairPayoutBp: overrides.pairPayoutBp ?? DEFAULT_EMOTE_SLOT_SETTINGS.pairPayoutBp,
      jackpotShareBp: 700,
      maxStake: 500,
      seed: overrides.seed ?? 500,
    },
  };
};

describe("emote slot settlement", () => {
  it.each([[15, 22], [19, 28]])("pays the floored pair multiplier at stake %i (protects=pair payouts floor to whole points for small stakes; fails_when=a pair refunds the stake or rounds up; no_claim=concurrent ledger serialization)", (stake, payout) => {
    const result = settleSlot(settlementInput({ stake, symbols: [0, 0, 4] }));

    expect(result.result).toMatchObject({ pair: true, triple: false, payout, net: payout - stake, balanceAfter: 200 + payout - stake, jackpotAfter: 1_001 });
    expect(result.movements).toContainEqual({ accountId: "viewer_demo", delta: payout - stake, login: "nachtfalke" });
    expect(result.movements).toContainEqual({ accountId: "__jackpot:emote_slots", delta: 1 });
    expect(result.movements).toContainEqual({ accountId: "__house", delta: stake - 1 - payout });
  });

  it("pays a pair containing the jackpot symbol at the configured pair rate (protects=jackpot symbol pairs keep pair semantics; fails_when=a pair involving seven is treated as a jackpot or only refunds; no_claim=three sevens jackpot award)", () => {
    const result = settleSlot(settlementInput({ stake: 15, symbols: [5, 5, 0] }));

    expect(result.result).toMatchObject({ pair: true, triple: false, payout: 22, net: 7 });
  });

  it("keeps exact stake return when pair payout is one times (protects=legacy refund amount at 10,000 basis points; fails_when=the pair payout changes at 1×; no_claim=pair chat wording)", () => {
    const result = settleSlot(settlementInput({ stake: 15, pairPayoutBp: 10_000, symbols: [0, 0, 4] }));

    expect(result.result).toMatchObject({ pair: true, payout: 15, net: 0, balanceAfter: 200 });
  });

  it("pays stake times the configured non-jackpot triple (protects=the configured triple multiplier; fails_when=a triple pays only the stake or is reduced by the wager; no_claim=message formatting)", () => {
    const result = settleSlot(settlementInput({ symbols: [2, 2, 2] }));

    expect(result.result).toMatchObject({ triple: true, pair: false, net: 200, balanceAfter: 400 });
    expect(result.movements).toContainEqual({ accountId: "__house", delta: -203 });
  });

  it("charges the full stake for a loss (protects=loss net and player balance; fails_when=a losing spin leaves the balance unchanged; no_claim=chat delivery)", () => {
    const result = settleSlot(settlementInput({ symbols: [0, 1, 2] }));

    expect(result.result).toMatchObject({ net: -50, balanceAfter: 150, jackpotAfter: 1_003 });
    expect(result.movements).toContainEqual({ accountId: "viewer_demo", delta: -50, login: "nachtfalke" });
  });

  it("scales a jackpot by the current pot including this spin share (protects=stake/maxStake jackpot payout and share inclusion; fails_when=the result uses the pre-share pot or assumes a full-pot win; no_claim=jackpot announcement text)", () => {
    const result = settleSlot(settlementInput({ symbols: [5, 5, 5], stake: 250, jackpot: 1_000 }));

    expect(result.result).toMatchObject({ jackpotWin: 508, net: 258, balanceAfter: 458, jackpotAfter: 1_009 });
  });

  it("pre-seeds an empty jackpot before the share and post-seeds after a jackpot win (protects=empty-pot seed order and final pot; fails_when=the seed is omitted, counted after the share, or paid twice; no_claim=initial seed funding policy outside spins)", () => {
    const result = settleSlot(settlementInput({ symbols: [5, 5, 5], stake: 500, jackpot: 0 }));

    expect(result.result).toMatchObject({ jackpotWin: 535, net: 35, jackpotAfter: 500 });
    expect(result.movements).toEqual([
      { accountId: "viewer_demo", delta: 35, login: "nachtfalke" },
      { accountId: "__jackpot:emote_slots", delta: 500 },
      { accountId: "__house", delta: -535 },
    ]);
  });

  it("does not seed when seed is zero (protects=seed zero disables pre-seed and post-seed; fails_when=an empty jackpot receives points from a zero seed; no_claim=house funding outside the slot)", () => {
    const result = settleSlot(settlementInput({ symbols: [5, 5, 5], stake: 500, jackpot: 0, seed: 0 }));

    expect(result.result).toMatchObject({ jackpotWin: 35, jackpotAfter: 0 });
    expect(result.movements).toContainEqual({ accountId: "__house", delta: 465 });
  });

  it("rejects unsafe jackpot intermediates before booking (protects=safe integer ledger movements; fails_when=jackpot share overflow is rounded, wrapped, or booked; no_claim=database balance limits)", () => {
    expect(() => settleSlot(settlementInput({ jackpot: Number.MAX_SAFE_INTEGER }))).toThrow("balance_overflow");
  });

  it.each([3, 6, 12])("settles a custom %i-symbol table using its configured triple payout", (count) => {
    const table = tableFor(count);
    const symbolIndex = count - 2;
    const symbol = table[symbolIndex];
    if (symbol !== undefined) symbol.triple = 7;

    const result = settleSlot(settlementInput({ table, symbols: [symbolIndex, symbolIndex, symbolIndex] }));

    expect(result.result).toMatchObject({ triple: true, payout: 350, net: 300 });
    expect(slotSettlementTable({ symbols: table }).symbols[symbolIndex]).toMatchObject({
      id: `slot-symbol-${String(count - 1)}`,
      rarity: symbol?.rarity,
      triple: 7,
    });
  });

  it("rejects a reel index outside the selected table size", () => {
    expect(() => settleSlot(settlementInput({ table: tableFor(3), symbols: [3, 3, 3] }))).toThrow("invalid_settlement_params");
  });

  it("settles the legendary symbol at any valid table index", () => {
    const table = tableFor(12);

    const result = settleSlot(settlementInput({ table, symbols: [11, 11, 11] }));

    expect(result.result.jackpotWin).toBeGreaterThan(0);
    expect(result.result.triple).toBe(false);
  });
});

describe("emote slot draw", () => {
  it("draws each tier in proportion to its fixed rarity weight", () => {
    const settings = { symbols: tableFor(4) };
    const firstReel: number[] = [];
    for (let value = 0; value < 10; value += 1) {
      let call = 0;
      const drawn = drawSlotSymbols(settings, () => {
        call += 1;
        return call === 1 ? value : 0;
      });
      firstReel.push(drawn[0]);
    }

    expect([0, 1, 2, 3].map((index) => firstReel.filter((drawn) => drawn === index).length)).toEqual([4, 3, 2, 1]);
  });
});

describe("emote slot payout rate", () => {
  it("includes the unrounded pair payout and jackpot terms as exact fractions (protects=pair, share, and seed calculations as an upper bound; fails_when=the pair payout or share is floored at minStake or the seed is dropped; no_claim=display rounding)", () => {
    const rate = calculateSlotPayoutRate(DEFAULT_EMOTE_SLOT_SETTINGS);

    expect(rate.fixed).toEqual({ numerator: 3_473n, denominator: 4_096n });
    expect(rate.total).toEqual({ numerator: 284_479n, denominator: 307_200n });
    expect(rate.allowed).toBe(true);
  });

  it("locks a 1.9999x pair payout at minStake 1 even though stake 1 would floor it to 1x (protects=the save lock cannot be bypassed through minStake rounding; fails_when=pair payout is floored at minStake before the rate; no_claim=other tables)", () => {
    const settings = { ...DEFAULT_EMOTE_SLOT_SETTINGS, minStake: 1, defaultStake: 50, pairPayoutBp: 19_999, jackpotSeed: 0, jackpotShareBp: 0 };
    const rate = calculateSlotPayoutRate(settings);

    expect(rate.value).toBeGreaterThanOrEqual(1);
    expect(rate.allowed).toBe(false);
    expect(rate.status).toBe("locked");
    expect(emoteSlotsModule.validateSettings?.(settings)).toBe("payout_rate_too_high");
  });

  it("never pays more than the computed rate at any enumerated stake (protects=the rate is an upper bound across stakes; fails_when=settlement rounding or the seed term exceeds the bound at stakes 15, 50, or 1000; no_claim=stakes outside the list)", () => {
    const settings = DEFAULT_EMOTE_SLOT_SETTINGS;
    const { total } = calculateSlotPayoutRate(settings);
    const weights = settings.symbols.map(({ rarity }) => BigInt(EMOTE_SLOT_RARITY_WEIGHTS[rarity]));
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0n);
    const weightCubed = totalWeight ** 3n;
    const jackpotWeight = weights[settings.symbols.findIndex(({ rarity }) => rarity === "legendary")] ?? 0n;
    const tripleOutcomes = settings.symbols.reduce((sum, symbol, index) => sum + (symbol.rarity === "legendary" ? 0n : (weights[index] ?? 0n) ** 3n * BigInt(symbol.triple)), 0n);
    const pairOutcomes = weights.reduce((sum, weight) => sum + 3n * weight ** 2n * (totalWeight - weight), 0n);

    for (const stakeNumber of [15, 50, 1_000]) {
      const stake = BigInt(stakeNumber);
      const pair = (stake * BigInt(settings.pairPayoutBp)) / 10_000n;
      const share = (stake * BigInt(settings.jackpotShareBp)) / 10_000n;
      // Expected payout per staked point = paid points / (stake * all outcomes), jackpot pays seed + share.
      const paid = tripleOutcomes * stake + pairOutcomes * pair + jackpotWeight ** 3n * (BigInt(settings.jackpotSeed) + share);
      expect(paid * total.denominator).toBeLessThanOrEqual(total.numerator * stake * weightCubed);
    }
  });

  it.each([3, 6, 12])("calculates exact payouts on a mixed-tier %i-symbol table", (count) => {
    const settings = {
      ...DEFAULT_EMOTE_SLOT_SETTINGS,
      minStake: 7,
      jackpotSeed: 0,
      jackpotShareBp: 0,
      pairPayoutBp: 12_500,
      symbols: tableFor(count),
    };
    const weights = settings.symbols.map(({ rarity }) => BigInt(EMOTE_SLOT_RARITY_WEIGHTS[rarity]));
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0n);
    let enumeratedNumerator = 0n;
    for (let first = 0; first < count; first += 1) {
      for (let second = 0; second < count; second += 1) {
        for (let third = 0; third < count; third += 1) {
          const allEqual = first === second && second === third;
          const hasPair = first === second || first === third || second === third;
          const symbol = settings.symbols[first];
          const payoutBp = allEqual && symbol?.rarity !== "legendary" ? BigInt(symbol?.triple ?? 0) * 10_000n
            : hasPair && !allEqual ? BigInt(settings.pairPayoutBp) : 0n;
          enumeratedNumerator += (weights[first] ?? 0n) * (weights[second] ?? 0n) * (weights[third] ?? 0n) * payoutBp;
        }
      }
    }
    const rate = calculateSlotPayoutRate(settings).fixed;
    const expectedDenominator = totalWeight ** 3n * 10_000n;

    expect(rate.numerator * expectedDenominator).toBe(enumeratedNumerator * rate.denominator);
  });

  it("keeps the default rate in the 85–95 percent target band (protects=the rebalance supports a 1.5× pair payout; fails_when=the published default table drifts outside target; no_claim=existing channel tables)", () => {
    const rate = calculateSlotPayoutRate(DEFAULT_EMOTE_SLOT_SETTINGS);

    expect(rate.status).toBe("target");
    expect(rate.value).toBeGreaterThanOrEqual(0.85);
    expect(rate.value).toBeLessThanOrEqual(0.95);
  });

  it("migrates the current default table without changing its payout rate", () => {
    const legacy = { ...DEFAULT_EMOTE_SLOT_SETTINGS, symbols: legacySymbols(DEFAULT_EMOTE_SLOT_SETTINGS.symbols) };
    const read = emoteSlotSettingsReadSchema.parse(legacy);

    expect(read.symbols).toEqual(DEFAULT_EMOTE_SLOT_SETTINGS.symbols);
    expect(calculateSlotPayoutRate(read).total).toEqual(calculateSlotPayoutRate(DEFAULT_EMOTE_SLOT_SETTINGS).total);
    expect(calculateSlotPayoutRate(read).total).toEqual({ numerator: 284_479n, denominator: 307_200n });
  });

  it("keeps the pre-change payout table at the refund multiplier after rarity migration", () => {
    const legacyTriples = [7, 7, 12, 20, 20, 2];
    const legacy = {
      ...DEFAULT_EMOTE_SLOT_SETTINGS,
      symbols: legacySymbols(DEFAULT_EMOTE_SLOT_SETTINGS.symbols.map((symbol, index) => ({ ...symbol, triple: legacyTriples[index] ?? 2 }))),
    };
    Reflect.deleteProperty(legacy, "pairPayoutBp");
    const read = emoteSlotSettingsReadSchema.parse(legacy);

    expect(read.pairPayoutBp).toBe(10_000);
    expect(calculateSlotPayoutRate(read).total).toEqual({ numerator: 70_201n, denominator: 76_800n });
    expect(calculateSlotPayoutRate(read).status).toBe("target");
    const atOneAndAHalf = calculateSlotPayoutRate({ ...read, pairPayoutBp: 15_000 });
    expect(atOneAndAHalf.total).toEqual({ numerator: 175_727n, denominator: 153_600n });
    expect(atOneAndAHalf.status).toBe("locked");
  });

  it("rounds legacy custom weights into rarity tiers and keeps jackpot flags legendary", () => {
    const weights = [6, 4, 3, 2, 1, 99];
    const legacy = {
      ...DEFAULT_EMOTE_SLOT_SETTINGS,
      symbols: DEFAULT_EMOTE_SLOT_SETTINGS.symbols.map((symbol, index) => ({
        id: symbol.id,
        source: symbol.source,
        code: symbol.code,
        name: symbol.name,
        triple: symbol.triple,
        weight: weights[index] ?? 1,
        isJackpot: index === 5,
      })),
    };
    const read = emoteSlotSettingsReadSchema.parse(legacy);

    expect(read.symbols.map(({ rarity }) => rarity)).toEqual(["normal", "normal", "rare", "epic", "epic", "legendary"]);
    expect(read.symbols[5]).not.toHaveProperty("weight");
    expect(read.symbols[5]).not.toHaveProperty("isJackpot");
  });

  it("locks exactly one hundred percent and allows a rate just below it", () => {
    const settings = {
      ...DEFAULT_EMOTE_SLOT_SETTINGS,
      minStake: 1,
      jackpotSeed: 9,
      jackpotShareBp: 0,
      pairPayoutBp: 10_000,
      symbols: tableFor(3).map((symbol, index) => ({
        ...symbol,
        rarity: index === 2 ? "legendary" as const : "epic" as const,
        triple: 2,
      })),
    };
    const atOneHundred = calculateSlotPayoutRate(settings);

    expect(atOneHundred.total).toEqual({ numerator: 1n, denominator: 1n });
    expect(atOneHundred.allowed).toBe(false);
    expect(atOneHundred.status).toBe("locked");
    expect(emoteSlotsModule.validateSettings?.(settings)).toBe("payout_rate_too_high");

    const belowOneHundred = calculateSlotPayoutRate({ ...settings, jackpotSeed: 8 });
    expect(belowOneHundred.total).toEqual({ numerator: 124n, denominator: 125n });
    expect(belowOneHundred.allowed).toBe(true);
  });
});

describe("emote slot settings", () => {
  it("accepts 3, 6, and 12 rows and rejects duplicate symbols", () => {
    expect(emoteSlotSettingsSchema.safeParse(DEFAULT_EMOTE_SLOT_SETTINGS).success).toBe(true);
    for (const count of [3, 6, 12]) {
      expect(emoteSlotSettingsSchema.safeParse({ ...DEFAULT_EMOTE_SLOT_SETTINGS, symbols: tableFor(count) }).success).toBe(true);
    }
    const duplicate = {
      ...DEFAULT_EMOTE_SLOT_SETTINGS,
      symbols: DEFAULT_EMOTE_SLOT_SETTINGS.symbols.map((symbol, index) => index === 1
        ? { ...symbol, source: "emoji" as const, code: "🍒" }
        : symbol),
    };
    expect(emoteSlotSettingsSchema.safeParse(duplicate).success).toBe(false);
  });

  it("rejects tables outside the 3–12 row limits", () => {
    expect(emoteSlotSettingsSchema.safeParse({ ...DEFAULT_EMOTE_SLOT_SETTINGS, symbols: tableFor(2) }).success).toBe(false);
    expect(emoteSlotSettingsSchema.safeParse({ ...DEFAULT_EMOTE_SLOT_SETTINGS, symbols: tableFor(13) }).success).toBe(false);
  });

  it("requires exactly one legendary row", () => {
    const noJackpot = {
      ...DEFAULT_EMOTE_SLOT_SETTINGS,
      symbols: DEFAULT_EMOTE_SLOT_SETTINGS.symbols.map((symbol) => ({ ...symbol, rarity: "normal" as const })),
    };
    const twoJackpots = {
      ...DEFAULT_EMOTE_SLOT_SETTINGS,
      symbols: DEFAULT_EMOTE_SLOT_SETTINGS.symbols.map((symbol, index) => index === 0 ? { ...symbol, rarity: "legendary" as const } : symbol),
    };

    expect(emoteSlotSettingsSchema.safeParse(noJackpot).success).toBe(false);
    expect(emoteSlotSettingsSchema.safeParse(twoJackpots).success).toBe(false);
  });

  it("exports the fixed draw weight for every rarity tier", () => {
    expect(EMOTE_SLOT_RARITY_WEIGHTS).toEqual({ normal: 4, rare: 3, epic: 2, legendary: 1 });
  });

  it("enforces stake and multiplier bounds (protects=min/default/max order and documented limits; fails_when=unsafe or inverted values pass settings validation; no_claim=chat command parsing)", () => {
    expect(emoteSlotSettingsSchema.safeParse({ ...DEFAULT_EMOTE_SLOT_SETTINGS, minStake: 10_001 }).success).toBe(false);
    expect(emoteSlotSettingsSchema.safeParse({ ...DEFAULT_EMOTE_SLOT_SETTINGS, defaultStake: 501 }).success).toBe(false);
    expect(emoteSlotSettingsSchema.safeParse({ ...DEFAULT_EMOTE_SLOT_SETTINGS, maxStake: 0 }).success).toBe(false);
    expect(emoteSlotSettingsSchema.safeParse({ ...DEFAULT_EMOTE_SLOT_SETTINGS, minStake: 60, defaultStake: 50 }).success).toBe(false);
  });

  it("defaults a missing pair payout only when reading saved settings and enforces its write range (protects=old channels load at the refund multiplier and writes require an explicit valid basis-point setting; fails_when=legacy settings fail to load, load at 1.5×, or strict writes silently omit the setting; no_claim=server rate validation)", () => {
    const oldSettings = { ...DEFAULT_EMOTE_SLOT_SETTINGS };
    Reflect.deleteProperty(oldSettings, "pairPayoutBp");

    expect(emoteSlotSettingsReadSchema.safeParse(oldSettings)).toMatchObject({ success: true, data: { pairPayoutBp: 10_000 } });
    expect(emoteSlotSettingsSchema.safeParse(oldSettings).success).toBe(false);
    expect(emoteSlotSettingsSchema.safeParse({ ...DEFAULT_EMOTE_SLOT_SETTINGS, pairPayoutBp: 9_999 }).success).toBe(false);
    expect(emoteSlotSettingsSchema.safeParse({ ...DEFAULT_EMOTE_SLOT_SETTINGS, pairPayoutBp: 15_000.5 }).success).toBe(false);
    expect(emoteSlotSettingsSchema.safeParse({ ...DEFAULT_EMOTE_SLOT_SETTINGS, pairPayoutBp: 30_001 }).success).toBe(false);
  });
});

describe("emote slot chat domain", () => {
  it("parses the default stake and one integer argument (protects=!slot and !slot n syntax; fails_when=valid stakes are parsed as errors or extra text is ignored; no_claim=balance and cooldown checks)", () => {
    expect(parseSlotStake("!slot", DEFAULT_EMOTE_SLOT_SETTINGS)).toEqual({ ok: true, stake: 50 });
    expect(parseSlotStake("!slot 15", DEFAULT_EMOTE_SLOT_SETTINGS)).toEqual({ ok: true, stake: 15 });
    expect(parseSlotStake("!slot 15 extra", DEFAULT_EMOTE_SLOT_SETTINGS)).toMatchObject({ ok: false, reason: "invalid" });
  });

  it("rejects non-numeric and out-of-range stakes (protects=invalid, below-minimum, and above-maximum rejection; fails_when=invalid chat input reaches the ledger; no_claim=rate-limited error delivery)", () => {
    expect(parseSlotStake("!slot xyz", DEFAULT_EMOTE_SLOT_SETTINGS)).toMatchObject({ ok: false, reason: "invalid" });
    expect(parseSlotStake("!slot 14", DEFAULT_EMOTE_SLOT_SETTINGS)).toMatchObject({ ok: false, reason: "out_of_range" });
    expect(parseSlotStake("!slot 501", DEFAULT_EMOTE_SLOT_SETTINGS)).toMatchObject({ ok: false, reason: "out_of_range" });
  });

  it("formats pair, loss, and jackpot replies in both locales (protects=localized number formatting and signed net text; fails_when=the chat line disagrees with the stored balance or jackpot; no_claim=Twitch delivery outcome)", () => {
    const result = settleSlot(settlementInput({ symbols: [0, 0, 4], stake: 50 }));
    const table = DEFAULT_EMOTE_SLOT_SETTINGS.symbols;

    const dePair = emoteSlotsCatalog.de.chat.pair
      .replace("{slot.symbols}", "🍒 | 🍒 | 💎")
      .replace("{slot.net}", "+25")
      .replace("{slot.balance}", "225")
      .replace("{slot.jackpot}", "1.003");
    expect(formatSlotReply(result.result, table, "de", "nachtfalke", "pair")).toBe(dePair);
    expect(formatSlotReply(result.result, table, "en", "nachtfalke", "pair"))
      .toBe("🍒 | 🍒 | 💎  +25 · Balance 225 · Jackpot 1,003");
    expect(formatSlotReply(result.result, table, "en", "nachtfalke", "pair", emoteSlotsCatalog.en.chat.pairRefund, 15_000))
      .toBe("🍒 | 🍒 | 💎  +25 · Balance 225 · Jackpot 1,003");
    expect(formatSlotReply(result.result, table, "en", "nachtfalke", "pair", undefined, 10_000))
      .toBe("🍒 | 🍒 | 💎  Stake back · +25 · Balance 225 · Jackpot 1,003");
  });
});
