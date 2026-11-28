import { describe, expect, it } from "vitest";

import {
  claimModuleAlarmSend,
  clearModuleAlarmSendTerminalDiagnostic,
  finishModuleAlarmSend,
  finishModuleAlarmSendClaims,
  markModuleAlarmSendRateLimited,
  readModuleAlarmSendClaim,
  type ClaimStorage,
} from "../../src/worker/durable/module-alarm-send-claims";
import { claimAutomatedChatOutput } from "../../src/worker/durable/automated-chat-output";

const storageFor = (): ClaimStorage => {
  const values = new Map<string, unknown>();
  let queue = Promise.resolve();
  return {
    get: (key) => Promise.resolve(values.get(key)),
    transaction: async (closure) => {
      const predecessor = queue;
      let release!: () => void;
      queue = new Promise<void>((resolve) => { release = resolve; });
      await predecessor;
      try {
        return await closure({
          get: (key) => Promise.resolve(values.get(key)),
          put: (key, value) => {
            values.set(key, value);
            return Promise.resolve();
          },
        });
      } finally {
        release();
      }
    },
  };
};

describe("module alarm send claims", () => {
  it("releases a rejected occurrence for retry and keeps ambiguous outcomes claimed", async () => {
    const storage = storageFor();

    expect(await claimModuleAlarmSend(storage, "occurrence-a", 10_000)).toBe(true);
    await finishModuleAlarmSend(storage, "occurrence-a", "rejected", 10_000);
    expect(await claimModuleAlarmSend(storage, "occurrence-a", 15_000)).toBe(true);
    await finishModuleAlarmSend(storage, "occurrence-a", "sent", 15_000);
    expect(await claimModuleAlarmSend(storage, "occurrence-a", 20_000)).toBe(false);

    expect(await claimModuleAlarmSend(storage, "occurrence-b", 20_000)).toBe(true);
    await finishModuleAlarmSend(storage, "occurrence-b", "ambiguous", 20_000);
    expect(await readModuleAlarmSendClaim(storage, "occurrence-b")).toMatchObject({ status: "sending" });
    expect(await claimModuleAlarmSend(storage, "occurrence-b", 25_000)).toBe(false);
  });

  it("shares the five-second channel limit with other automated chat outputs", async () => {
    const storage = storageFor();

    expect(await claimModuleAlarmSend(storage, "first", 10_000)).toBe(true);
    expect(await claimAutomatedChatOutput(storage, 14_999)).toBe(false);
    expect(await claimAutomatedChatOutput(storage, 15_000)).toBe(true);
    expect(await claimModuleAlarmSend(storage, "second", 19_999)).toBe("rate_limited");
    expect(await claimModuleAlarmSend(storage, "second", 20_000)).toBe(true);
  });

  it("keeps a cooldown deadline with the shoutout claim for enqueue recovery", async () => {
    const storage = storageFor();
    const retryAt = 10_000 + 120_000;
    const giveUpAt = retryAt + 10 * 60_000;

    expect(await claimModuleAlarmSend(storage, "raid:shoutout:raid-a", 10_000, undefined, { automated: false })).toBe(true);
    expect(await markModuleAlarmSendRateLimited(storage, "raid:shoutout:raid-a", 10_001, retryAt, {
      giveUpAt,
      retryFailureLogged: false,
    })).toBe(true);

    expect(await readModuleAlarmSendClaim(storage, "raid:shoutout:raid-a")).toEqual({
      status: "rate_limited",
      at: 10_001,
      retryAt,
      giveUpAt,
      retryFailureLogged: false,
    });
    expect(await claimModuleAlarmSend(storage, "raid:shoutout:raid-a", 10_002, undefined, { automated: false })).toBe(false);

    expect(await markModuleAlarmSendRateLimited(storage, "raid:shoutout:raid-a", 10_003, retryAt + 60_000, {
      giveUpAt,
      retryFailureLogged: true,
      failureReason: "app_token_unavailable",
    })).toBe(true);
    expect(await readModuleAlarmSendClaim(storage, "raid:shoutout:raid-a")).toMatchObject({
      retryAt: retryAt + 60_000,
      giveUpAt,
      retryFailureLogged: true,
      failureReason: "app_token_unavailable",
    });
  });

  it("stores and clears an idempotent terminal diagnostic with failed shoutout claims", async () => {
    const storage = storageFor();
    const occurrenceKey = "raid:shoutout:raid-a";
    const terminalDiagnostic = {
      triggerId: "raid-trigger-a",
      detail: { cause: "app_token_unavailable", from: "channel-a", to: "source-a", retried: true },
    };

    await finishModuleAlarmSendClaims(storage, [occurrenceKey, `${occurrenceKey}:retry`], {
      status: "failed",
      failureReason: "app_token_unavailable",
      terminalDiagnostic,
    }, 10_000);

    expect(await readModuleAlarmSendClaim(storage, occurrenceKey)).toMatchObject({
      status: "failed",
      failureReason: "app_token_unavailable",
      terminalDiagnostic,
    });
    expect(await readModuleAlarmSendClaim(storage, `${occurrenceKey}:retry`)).toMatchObject({
      status: "failed",
      failureReason: "app_token_unavailable",
    });

    await clearModuleAlarmSendTerminalDiagnostic(storage, occurrenceKey);

    expect(await readModuleAlarmSendClaim(storage, occurrenceKey)).toMatchObject({
      status: "failed",
      failureReason: "app_token_unavailable",
    });
    expect(await readModuleAlarmSendClaim(storage, occurrenceKey)).not.toHaveProperty("terminalDiagnostic");
  });

  it("claims eight direct replies without spending the automated allowance and never reclaims them", async () => {
    const storage = storageFor();
    const firstAttempts = await Promise.all(Array.from({ length: 8 }, (_, index) =>
      claimModuleAlarmSend(storage, `duel:${String(index)}`, 10_000, undefined, { automated: false }),
    ));
    const retries = await Promise.all(Array.from({ length: 8 }, (_, index) =>
      claimModuleAlarmSend(storage, `duel:${String(index)}`, 10_001, undefined, { automated: false }),
    ));

    expect(firstAttempts).toEqual(Array.from({ length: 8 }, () => true));
    expect(retries).toEqual(Array.from({ length: 8 }, () => false));
    expect(await claimAutomatedChatOutput(storage, 10_002)).toBe(true);
  });
});
